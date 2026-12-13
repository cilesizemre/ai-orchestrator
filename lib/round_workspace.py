import ctypes
import errno
import filecmp
import hashlib
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import unicodedata
import uuid
from contextlib import contextmanager
from pathlib import Path

CLONE_NOFOLLOW = 0x0001
RENAME_EXCL = 0x0004
ACL_TYPE_EXTENDED = 0x00000100
XATTR_NOFOLLOW = 0x0001
XATTR_RESOURCE_FORK = b'com.apple.ResourceFork'
NOT_SUPPORTED = frozenset((errno.ENOTSUP, errno.EOPNOTSUPP))
LOCK_FLAGS = stat.UF_IMMUTABLE | stat.UF_APPEND | stat.SF_IMMUTABLE | stat.SF_APPEND
PRIVATE_MODE = 0o700
PRIVATE_UMASK = 0o077
GIT_NAME = '.git'
GITLINK_PREFIX = b'160000 '
FILE_MODE = '100644'
EXEC_MODE = '100755'
LINK_MODE = '120000'
CHECK_IGNORE_NO_MATCH = 1
PRINTABLE = range(0x20, 0x7f)
TEMP_PREFIX = '.ai-impl-'
ROUND_PREFIX = 'round-'
EVIDENCE_INCOMPLETE = 'evidence-incomplete'
STAGE_INCOMPLETE = 'changes.patch.incomplete'
FORCE = '--force'
FINAL_DISPOSITIONS = ('published', 'discarded')
DISCARDING_PREFIX = 'checkout.discarding-'
MANIFEST = 'manifest'
STAGE_PROJECTION = 'stage-projection'
HELD_SIGNALS = (signal.SIGTERM, signal.SIGHUP, signal.SIGINT)
MAPPED_SIGNALS = (signal.SIGTERM, signal.SIGHUP)
RECOVER_REFUSED = 9
CACHE_NAMES = frozenset('node_modules dist release test-results playwright-report .vite .vitest-cache .next .turbo coverage'.split())
UNITY_NAMES = frozenset('Library Temp Logs obj UserSettings Build Builds .vs .idea'.split())
UNITY_GENERATED = ('.csproj', '.sln', '.slnx')
UNITY_MARKER = 'ProjectSettings/ProjectVersion.txt'
SKIPPABLE_ERRORS = frozenset((errno.EACCES, errno.EPERM))
FATAL_ERRORS = frozenset((errno.ENOSPC, errno.EDQUOT, errno.EIO))
SKIPPABLE_DITTO = ('Permission denied', 'Operation not permitted')
PROTECTED_FILE = Path(__file__).resolve().parent.parent / 'config' / 'protected-paths'

LIBC = ctypes.CDLL(None, use_errno=True)
LIBC.clonefile.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint32)
LIBC.renamex_np.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
LIBC.acl_get_link_np.argtypes = (ctypes.c_char_p, ctypes.c_int)
LIBC.acl_get_link_np.restype = ctypes.c_void_p
LIBC.acl_size.argtypes = (ctypes.c_void_p,)
LIBC.acl_size.restype = ctypes.c_ssize_t
LIBC.acl_copy_ext.argtypes = (ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ssize_t)
LIBC.acl_copy_ext.restype = ctypes.c_ssize_t
LIBC.acl_free.argtypes = (ctypes.c_void_p,)
LIBC.acl_init.argtypes = (ctypes.c_int,)
LIBC.acl_init.restype = ctypes.c_void_p
LIBC.acl_set_link_np.argtypes = (ctypes.c_char_p, ctypes.c_int, ctypes.c_void_p)
LIBC.listxattr.argtypes = (ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int)
LIBC.listxattr.restype = ctypes.c_ssize_t
LIBC.getxattr.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t,
                          ctypes.c_uint32, ctypes.c_int)
LIBC.getxattr.restype = ctypes.c_ssize_t


class WorkspaceError(Exception):
    pass


class CrossDevice(Exception):
    pass


class EvidenceError(WorkspaceError):
    def __init__(self, missing, reason):
        super().__init__(reason)
        self.missing = missing


class Conflict(Exception):
    def __init__(self, paths):
        super().__init__(', '.join(paths))
        self.paths = paths


class Interrupted(BaseException):
    def __init__(self, signum):
        super().__init__(f'interrupted by signal {signum}')
        self.signum = signum


def raise_interrupted(signum, frame):
    raise Interrupted(signum)


def map_signals():
    for signum in MAPPED_SIGNALS:
        if signal.getsignal(signum) != signal.SIG_IGN:
            signal.signal(signum, raise_interrupted)


@contextmanager
def signals_held():
    previous = signal.pthread_sigmask(signal.SIG_BLOCK, HELD_SIGNALS)
    try:
        yield
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, previous)


def note(text):
    print(text, flush=True)


def git(*args, data=None, stdin=None, env=None):
    return subprocess.run(['git', *args], input=data, stdin=stdin, env=env,
                          stdout=subprocess.PIPE, check=True).stdout


def git_text(*args):
    return os.fsdecode(git(*args).rstrip(b'\n'))


def git_path(repo, name):
    return Path(git_text('-C', repo, 'rev-parse', '--path-format=absolute', '--git-path', name))


def put(path, data, *, durable=False):
    temp = path.with_name(path.name + '.tmp')
    try:
        with temp.open('wb') as stream:
            stream.write(data)
            if durable:
                stream.flush()
                os.fsync(stream.fileno())
        os.replace(temp, path)
        if durable:
            fsync_dir(path.parent)
    except BaseException:
        try:
            temp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def fsync_file(path):
    with path.open('rb') as stream:
        os.fsync(stream.fileno())


def file_hash(path):
    digest = hashlib.sha256()
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise OSError(errno.EINVAL, 'not a regular file', os.fspath(path))
        for block in iter(lambda: stream.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def link_hash(target):
    return hashlib.sha256(os.fsencode(target)).hexdigest()


def checked_native(result, path):
    if result < 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), os.fsdecode(path))
    return result


def rename_exclusive(source, dest):
    checked_native(LIBC.renamex_np(os.fsencode(source), os.fsencode(dest), RENAME_EXCL), dest)


def describe(error):
    if isinstance(error, OSError) and error.strerror:
        return f'{error.strerror} ({error.filename})' if error.filename else error.strerror
    return str(error)


def put_json(path, value):
    put(path, json.dumps(value, sort_keys=True).encode())


def read_bytes(path):
    return path.read_bytes() if path.exists() else b''


def read_json(path, default=None):
    return json.loads(path.read_bytes()) if path.exists() else default


def listing(paths):
    return b''.join(b'  ' + os.fsencode(p).replace(b'\n', b'?') + b'\n' for p in sorted(paths))


def join(rel, name):
    return f'{rel}/{name}' if rel else name


def lstat(path):
    try:
        return os.lstat(path)
    except (FileNotFoundError, NotADirectoryError):
        return None


def kind(info):
    if info is None:
        return None
    if stat.S_ISDIR(info.st_mode):
        return 'dir'
    if stat.S_ISREG(info.st_mode):
        return 'file'
    if stat.S_ISLNK(info.st_mode):
        return 'link'
    return 'special'


def leaf(info):
    found = kind(info)
    return found if found in ('file', 'link') else None


def is_dir(path):
    return kind(lstat(path)) == 'dir'


def same_leaf(first, second):
    first_info, second_info = lstat(first), lstat(second)
    found = leaf(first_info)
    if found != leaf(second_info):
        return False
    if found == 'link':
        return os.readlink(first) == os.readlink(second)
    if found == 'file':
        return (stat.S_IMODE(first_info.st_mode) == stat.S_IMODE(second_info.st_mode)
                and filecmp.cmp(first, second, shallow=False))
    return True


def protected_names():
    try:
        names = frozenset(line.strip().casefold() for line in PROTECTED_FILE.read_text().splitlines() if line.strip())
    except (OSError, UnicodeError) as error:
        raise WorkspaceError(f'cannot read the protected path list {PROTECTED_FILE}: {describe(error)}') from error
    if not names:
        raise WorkspaceError(f'the protected path list {PROTECTED_FILE} is empty')
    return names


def folded(name):
    return unicodedata.normalize('NFD', name).casefold()


def clone(source, dest):
    if LIBC.clonefile(os.fsencode(source), os.fsencode(dest), CLONE_NOFOLLOW) == 0:
        return 0
    return ctypes.get_errno()


def copy_entry(source, dest):
    error = clone(source, dest)
    if error == errno.EXDEV:
        if os.path.islink(source):
            os.symlink(os.readlink(source), dest)
        else:
            subprocess.run(['ditto', source, dest], check=True)
    elif error:
        raise OSError(error, os.strerror(error), str(source))


def clone_children(source, dest, rel, skip, skipped):
    try:
        names = sorted(os.listdir(source))
    except PermissionError:
        if not rel:
            raise
        skipped.append(rel)
        return False
    for name in names:
        path = join(rel, name)
        if path in skip:
            continue
        error = 0
        if not any(s.startswith(path + '/') for s in skip):
            error = clone(source / name, dest / name)
            if error == errno.EXDEV:
                raise CrossDevice()
            if error == 0:
                continue
        info = os.lstat(source / name)
        found = kind(info)
        if error in FATAL_ERRORS or (found in ('file', 'link') and error and error not in SKIPPABLE_ERRORS):
            raise OSError(error, os.strerror(error), str(source / name))
        if found != 'dir':
            skipped.append(path)
            continue
        os.mkdir(dest / name, PRIVATE_MODE)
        if clone_children(source / name, dest / name, path, skip, skipped):
            os.chmod(dest / name, stat.S_IMODE(info.st_mode))
        else:
            os.rmdir(dest / name)
    return True


def skippable_ditto(line):
    return any(text in line for text in SKIPPABLE_DITTO)


def ditto_children(source, dest, skip):
    messages = []
    for name in sorted(os.listdir(source)):
        if name not in skip:
            proc = subprocess.run(['ditto', source / name, dest / name], stderr=subprocess.PIPE)
            lines = proc.stderr.decode(errors='replace').splitlines()
            if proc.returncode != 0 and not (lines and all(skippable_ditto(line) for line in lines)):
                raise WorkspaceError(f'could not copy {source / name}: {"; ".join(lines) or f"ditto exit {proc.returncode}"}')
            messages += lines
    return messages


def clone_tree(source, dest, skip):
    os.mkdir(dest, PRIVATE_MODE)
    skipped = []
    try:
        clone_children(source, dest, '', skip, skipped)
        return skipped
    except CrossDevice:
        remove_tree(dest)
        os.mkdir(dest, PRIVATE_MODE)
        note('WARNING: the state dir is on another volume than the repo, so the repo is copied with ditto instead of cloned')
        return ditto_children(source, dest, skip)


def strip_acl(path):
    empty = LIBC.acl_init(0)
    try:
        LIBC.acl_set_link_np(os.fsencode(path), ACL_TYPE_EXTENDED, empty)
    finally:
        LIBC.acl_free(empty)


def unlock(path):
    info = os.lstat(path)
    if info.st_flags:
        os.chflags(path, 0, follow_symlinks=False)
    if has_acl(path):
        strip_acl(path)
    if kind(info) == 'dir':
        os.chmod(path, stat.S_IMODE(info.st_mode) | stat.S_IRWXU)
        for name in os.listdir(path):
            unlock(os.path.join(path, name))


def remove_entry(path):
    if is_dir(path):
        shutil.rmtree(path)
    else:
        os.unlink(path)


def remove_tree(path):
    if not os.path.lexists(path):
        return
    try:
        remove_entry(path)
    except OSError:
        unlock(path)
        remove_entry(path)


def has_acl(path):
    acl = LIBC.acl_get_link_np(os.fsencode(path), ACL_TYPE_EXTENDED)
    if acl:
        LIBC.acl_free(acl)
    return bool(acl)


def locked(path):
    return bool(os.lstat(path).st_flags & LOCK_FLAGS) or has_acl(path)


def clear_locks(path):
    flags = os.lstat(path).st_flags
    if flags & LOCK_FLAGS:
        os.chflags(path, flags & ~LOCK_FLAGS, follow_symlinks=False)


def gitlinks(repo):
    names = []
    for record in git('-C', repo, 'ls-files', '--stage', '-z').split(b'\0'):
        if record.startswith(GITLINK_PREFIX):
            name = os.fsdecode(record.split(b'\t', 1)[1])
            if name not in names:
                names.append(name)
    return names


def project_paths(source, rel=''):
    paths = [rel]
    for name in gitlinks(source / rel):
        sub = join(rel, name)
        if os.path.lexists(source / sub / GIT_NAME):
            paths += project_paths(source, sub)
    return paths


def exclude_patterns(source):
    files = []
    configured = subprocess.run(['git', '-C', source, 'config', '--path', '--get', 'core.excludesFile'],
                                stdout=subprocess.PIPE)
    if configured.returncode == 0:
        files.append(source / os.fsdecode(configured.stdout.rstrip(b'\n')))
    files.append(git_path(source, 'info/exclude'))
    return b''.join(f.read_bytes() + b'\n' for f in files if f.is_file())


def set_head(source, dest, head):
    branch = subprocess.run(['git', '-C', source, 'symbolic-ref', '-q', 'HEAD'], stdout=subprocess.PIPE)
    if branch.returncode == 0:
        ref = os.fsdecode(branch.stdout.rstrip(b'\n'))
        git('-C', dest, 'update-ref', ref, head)
        git('-C', dest, 'symbolic-ref', 'HEAD', ref)
    else:
        git('-C', dest, 'update-ref', '--no-deref', 'HEAD', head)


def init_git(source, dest, meta):
    object_format = git_text('-C', source, 'rev-parse', '--show-object-format')
    for repo in (dest, meta):
        git('init', '-q', '--template=', f'--object-format={object_format}', repo)
    alternates = dest / GIT_NAME / 'objects' / 'info' / 'alternates'
    alternates.parent.mkdir(parents=True, exist_ok=True)
    alternates.write_bytes(os.fsencode(git_path(source, 'objects')) + b'\n')
    head = git_text('-C', source, 'rev-parse', 'HEAD')
    set_head(source, dest, head)
    index, shallow, patterns = git_path(source, 'index'), git_path(source, 'shallow'), exclude_patterns(source)
    for repo in (dest / GIT_NAME, meta / GIT_NAME):
        for shared in index.parent.glob('sharedindex.*'):
            shutil.copyfile(shared, repo / shared.name)
        if index.is_file():
            shutil.copyfile(index, repo / 'index')
        (repo / 'info').mkdir(exist_ok=True)
        (repo / 'info' / 'exclude').write_bytes(patterns)
    if shallow.is_file():
        shutil.copyfile(shallow, dest / GIT_NAME / 'shallow')
    return head


class Workspace:
    def __init__(self, source, round_dir, caller_umask):
        self.source = Path(source)
        self.repo_dir_mode = 0o777 & ~caller_umask
        self.dir = Path(round_dir)
        self.stage = self.dir.parent
        self.checkout = self.stage / 'checkout'
        self.baseline = self.dir / 'baseline'
        self.meta_root = self.dir / 'git'
        self.journal = self.dir / 'journal'
        self.projection = self.journal / STAGE_PROJECTION
        self.mark = self.dir / 'seed.mark'
        self.state_file = self.dir / 'workspace.json'

    def meta(self, number):
        return self.meta_root / str(number)

    def number(self):
        return self.dir.name[len(ROUND_PREFIX):]

    def mark_incomplete(self, reason):
        best_effort(lambda: put(self.dir / EVIDENCE_INCOMPLETE, (reason + '\n').encode()),
                    f'could not write {self.dir / EVIDENCE_INCOMPLETE}')

    def make_repo_dir(self, path):
        os.mkdir(path)
        os.chmod(path, self.repo_dir_mode)

    def private_dirs(self):
        return self.checkout, self.baseline, self.meta_root, self.journal

    def remove_private(self):
        for path in self.private_dirs():
            try:
                remove_tree(path)
            except OSError as error:
                raise WorkspaceError(f'could not remove {path}: {error.strerror}') from error

    def set_disposition(self, value):
        put(self.dir / 'disposition', (value + '\n').encode(), durable=value == 'published')

    def disposition(self):
        recorded = self.dir / 'disposition'
        return recorded.read_text().strip() if recorded.is_file() else None

    def set_aside(self):
        if not os.path.lexists(self.checkout):
            return None
        aside = self.stage / f'{DISCARDING_PREFIX}{uuid.uuid4().hex}'
        os.rename(self.checkout, aside)
        return aside

    def clear_discarding(self):
        for path in self.stage.glob(DISCARDING_PREFIX + '*'):
            best_effort(lambda path=path: remove_tree(path), f'could not remove the discarded checkout {path}')

    def previous_disposition(self):
        rounds = [p for p in self.stage.glob(ROUND_PREFIX + '*')
                  if p != self.dir and p.name[len(ROUND_PREFIX):].isdigit() and p.is_dir()]
        if not rounds:
            return None
        latest = max(rounds, key=lambda p: int(p.name[len(ROUND_PREFIX):]))
        recorded = latest / 'disposition'
        return recorded.read_text().strip() if recorded.is_file() else None

    def clear_leftover(self):
        if not os.path.lexists(self.checkout):
            return
        if self.previous_disposition() not in FINAL_DISPOSITIONS:
            raise WorkspaceError(f'a previous round still owns {self.checkout}')
        remove_tree(self.checkout)

    def clear_journal(self):
        if not os.path.lexists(self.journal):
            return
        if is_dir(self.journal) and not os.listdir(self.journal):
            os.rmdir(self.journal)
            return
        raise WorkspaceError(f'{self.journal} holds files from an unfinished publish; '
                             f'run impl workspace {self.stage.name} recover first')


def seed(work):
    if work.stage.is_relative_to(work.source) or work.source.is_relative_to(work.stage):
        raise WorkspaceError('the state dir and the repo must not contain each other')
    work.clear_leftover()
    try:
        skipped = clone_tree(work.source, work.checkout, {GIT_NAME})
        projects = project_paths(work.source)
        git_dirs = {join(rel, GIT_NAME) for rel in projects}
        for path in git_dirs - {GIT_NAME}:
            remove_tree(work.checkout / path)
        work.meta_root.mkdir(PRIVATE_MODE)
        heads = [init_git(work.source / rel, work.checkout / rel, work.meta(n)) for n, rel in enumerate(projects)]
        generated = generated_dirs(work.checkout, Classifier(work, projects))
        clone_tree(work.checkout, work.baseline, git_dirs | set(generated))
        work.mark.touch()
        put_json(work.state_file, dict(projects=projects, heads=heads, generated=generated,
                                       mark=os.stat(work.mark).st_ctime_ns))
    except BaseException:
        for path in work.private_dirs():
            try:
                remove_tree(path)
            except OSError:
                pass
        raise
    for item in skipped:
        note(f'WARNING: not copied into the private workspace (unreadable or special): {item}')


class Classifier:
    def __init__(self, work, projects):
        self.work = work
        self.projects = projects
        self.tracked_files = {}
        self.tracked_dirs = {}
        self.skips = {}
        self.unity = None

    def owner(self, path):
        numbers = [n for n, rel in enumerate(self.projects) if not rel or path.startswith(rel + '/')]
        return max(numbers, key=lambda n: len(self.projects[n]))

    def git(self, number, worktree, *args, data=None):
        return subprocess.run(['git', '-C', worktree, f'--git-dir={self.work.meta(number) / GIT_NAME}',
                               '--work-tree=.', *args], input=data, stdout=subprocess.PIPE)

    def files(self, number):
        if number not in self.tracked_files:
            rel = self.projects[number]
            proc = self.git(number, self.work.meta(number), 'ls-files', '-z')
            if proc.returncode != 0:
                raise WorkspaceError(f'cannot list the tracked files of {rel or "the repo"}')
            self.tracked_files[number] = {join(rel, os.fsdecode(p)) for p in proc.stdout.split(b'\0') if p}
        return self.tracked_files[number]

    def dirs(self, number):
        if number not in self.tracked_dirs:
            self.tracked_dirs[number] = {str(parent) for path in self.files(number) for parent in Path(path).parents}
        return self.tracked_dirs[number]

    def unity_roots(self):
        if self.unity is None:
            marker = '/' + UNITY_MARKER
            tracked = set().union(*(self.files(n) for n in range(len(self.projects))))
            self.unity = {p[:-len(marker)] for p in tracked if p.endswith(marker)}
            if UNITY_MARKER in tracked:
                self.unity.add('')
        return self.unity

    def ignored_at(self, root, paths):
        groups = {}
        for path in paths:
            groups.setdefault(self.owner(path), []).append(path)
        found = set()
        for number, group in groups.items():
            rel = self.projects[number]
            candidates = [p for p in group if p not in self.files(number)]
            if not candidates or (rel and not is_dir(root / rel)):
                continue
            data = b''.join(os.fsencode(p[len(rel) + 1:] if rel else p) + b'\0' for p in candidates)
            proc = self.git(number, root / rel, 'check-ignore', '--no-index', '-z', '--stdin', data=data)
            if proc.returncode not in (0, CHECK_IGNORE_NO_MATCH):
                raise WorkspaceError(f'git check-ignore failed in {root / rel}')
            found |= {join(rel, os.fsdecode(p)) for p in proc.stdout.split(b'\0') if p}
        return found

    def generated_name(self, path):
        parent, _, name = path.rpartition('/')
        return name in CACHE_NAMES or name in UNITY_NAMES and (not parent or parent in self.unity_roots())

    def skip_dir(self, path, roots):
        if not self.generated_name(path):
            return False
        if path not in self.skips:
            untracked = path not in self.dirs(self.owner(path))
            self.skips[path] = untracked and any(self.ignored_at(root, [path]) for root in roots)
        return self.skips[path]

    def unity_generated(self, path):
        parent = path.rpartition('/')[0]
        return path.endswith(UNITY_GENERATED) and parent in self.unity_roots()


def scan(directory, strict):
    try:
        with os.scandir(directory) as entries:
            return {e.name: e for e in entries if e.name.lower() != GIT_NAME}
    except (FileNotFoundError, NotADirectoryError):
        return {}
    except OSError as error:
        if strict:
            raise
        note(f'WARNING: could not read {directory}: {error.strerror}')
        return {}


def entry_kind(entry):
    if entry is None:
        return None
    if entry.is_symlink():
        return 'link'
    if entry.is_dir(follow_symlinks=False):
        return 'dir'
    if entry.is_file(follow_symlinks=False):
        return 'file'
    return 'special'


def leaf_kind(found):
    return found if found in ('file', 'link') else None


def unchanged(work, path, strict):
    try:
        return same_leaf(work.checkout / path, work.baseline / path)
    except OSError:
        if strict:
            raise
        return False


def read_state(work):
    state = read_json(work.state_file)
    if state is None:
        raise WorkspaceError(f'the round has no workspace record ({work.state_file})')
    return state


def ignored_changes(work, classifier, delta):
    return (classifier.ignored_at(work.checkout, [p for p, (a, _) in delta.items() if a])
            | classifier.ignored_at(work.baseline, [p for p, (_, b) in delta.items() if b]))


def generated_dirs(root, classifier):
    found = []

    def visit(rel):
        for name, entry in sorted(scan(root / rel, strict=False).items()):
            path = join(rel, name)
            if entry_kind(entry) != 'dir':
                continue
            if classifier.skip_dir(path, [root]):
                found.append(path)
            else:
                visit(path)

    visit('')
    return found


def changes(work, classifier, generated, mark, strict):
    delta = {}

    def visit(rel, in_checkout, in_baseline):
        after = scan(work.checkout / rel, strict) if in_checkout else {}
        before = scan(work.baseline / rel, strict) if in_baseline else {}
        for name in sorted(after.keys() | before.keys()):
            path = join(rel, name)
            after_kind, before_kind = entry_kind(after.get(name)), entry_kind(before.get(name))
            roots = [root for root, found in ((work.checkout, after_kind), (work.baseline, before_kind)) if found == 'dir']
            if roots and path not in generated and not classifier.skip_dir(path, roots):
                visit(path, after_kind == 'dir', before_kind == 'dir')
            after_leaf, before_leaf = leaf_kind(after_kind), leaf_kind(before_kind)
            if after_leaf != before_leaf:
                delta[path] = (after_leaf, before_leaf)
            elif after_leaf and after[name].stat(follow_symlinks=False).st_ctime_ns >= mark:
                if not unchanged(work, path, strict):
                    delta[path] = (after_leaf, before_leaf)

    visit('', True, True)
    return delta


def quoted(path):
    raw = os.fsencode(path)
    return b'"' + b''.join(bytes([c]) if c in PRINTABLE and c not in b'"\\' else b'\\%03o' % c for c in raw) + b'"\n'


class Evidence:
    def __init__(self, stage, object_format=None):
        self.dir = stage / 'evidence.git'
        if not self.dir.exists():
            options = [f'--object-format={object_format}'] if object_format else []
            git('init', '-q', '--bare', '--template=', *options, self.dir)

    def git(self, *args, data=None, stdin=None, env=None):
        return git(f'--git-dir={self.dir}', *args, data=data, stdin=stdin, env=env)

    def blob(self, data=None, *, stdin=None):
        return self.git('hash-object', '-w', '--stdin', data=data, stdin=stdin).strip().decode()

    def snapshot(self, root, paths):
        values = {p: [LINK_MODE, self.blob(os.fsencode(os.readlink(root / p)))] for p in paths if os.path.islink(root / p)}
        files = [p for p in paths if p not in values]
        if files:
            data = b''.join(quoted(root / p) for p in files)
            oids = self.git('hash-object', '-w', '--no-filters', '--stdin-paths', data=data).split()
            for path, oid in zip(files, oids):
                mode = EXEC_MODE if os.lstat(root / path).st_mode & stat.S_IXUSR else FILE_MODE
                values[path] = [mode, oid.decode()]
        return values

    def tree(self, values):
        with tempfile.TemporaryDirectory() as temp:
            env = dict(os.environ, GIT_INDEX_FILE=os.path.join(temp, 'index'))
            self.git('read-tree', '--empty', env=env)
            data = b''.join(f'{mode} {oid}\t'.encode() + os.fsencode(p) + b'\0' for p, (mode, oid) in sorted(values.items()))
            self.git('update-index', '-z', '--index-info', data=data, env=env)
            return self.git('write-tree', env=env).strip().decode()

    def diff(self, before, after):
        return self.git('-c', 'core.quotepath=false', 'diff', '--binary', '--no-renames', '--no-color', '--no-ext-diff',
                        '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', self.tree(before), self.tree(after), '--')

    def merge(self, current, base, other):
        if any(value is None or value[0] == LINK_MODE for value in (current, base, other)):
            raise WorkspaceError('only file contents can be merged')
        with tempfile.TemporaryDirectory() as temp:
            names = []
            for name, value in zip(('current', 'base', 'other'), (current, base, other)):
                path = Path(temp) / name
                path.write_bytes(self.git('cat-file', 'blob', value[1]))
                names.append(path)
            merged = subprocess.run(['git', 'merge-file', '-p', '--quiet', *names], stdout=subprocess.PIPE)
            if merged.returncode != 0:
                raise WorkspaceError('the changes overlap')
            mode = other[0] if other[0] != base[0] else current[0]
            return [mode, self.blob(merged.stdout)]


def copy_into(root, temp, path, label):
    target = temp / path
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        copy_entry(root / path, target)
        clear_locks(target)
    except (OSError, subprocess.CalledProcessError) as error:
        raise WorkspaceError(f'could not copy {path} into {label}: {describe(error)}') from error


def drop_temp(path):
    try:
        remove_tree(path)
    except OSError:
        pass


def swap_in(temp, dest):
    if not os.path.lexists(dest):
        os.rename(temp, dest)
        return
    old = dest.with_name(f'.{dest.name}.old')
    remove_tree(old)
    os.rename(dest, old)
    try:
        os.rename(temp, dest)
    except OSError:
        os.rename(old, dest)
        raise
    best_effort(lambda: remove_tree(old), f'could not remove the older copies in {old}')


def archive(root, dest, paths):
    if not paths:
        return
    temp = dest.with_name(f'.{dest.name}.tmp')
    remove_tree(temp)
    try:
        for path in paths:
            copy_into(root, temp, path, dest.name + '/')
        swap_in(temp, dest)
    except BaseException:
        drop_temp(temp)
        raise


def evidence_names(patch_name, keep_copies):
    return ['ignored/', 'ignored.changed', *(['reverted/'] if keep_copies else []), patch_name, 'changes.txt']


def evidence_reason(name, error):
    if isinstance(error, WorkspaceError):
        return str(error)
    return f'could not write {name}: {describe(error)}'


class Round:
    def __init__(self, work, strict):
        self.work = work
        state = read_state(work)
        self.projects, self.heads = state['projects'], state['heads']
        self.classifier = Classifier(work, self.projects)
        self.delta = changes(work, self.classifier, set(state['generated']), state['mark'], strict)
        self.evidence = Evidence(work.stage)
        self.publishable = {}
        self.shown = []
        self.before = {}
        self.after = {}

    def record(self, patch_name, keep_copies):
        steps = {'ignored/': self.save_ignored, 'ignored.changed': self.list_ignored, 'reverted/': self.save_copies,
                 patch_name: lambda: self.save_patch(patch_name), 'changes.txt': self.list_changes}
        names = evidence_names(patch_name, keep_copies)
        for done, name in enumerate(names):
            try:
                steps[name]()
            except (WorkspaceError, OSError, subprocess.CalledProcessError) as error:
                raise EvidenceError(names[done:], evidence_reason(name, error)) from error
        (self.work.dir / EVIDENCE_INCOMPLETE).unlink(missing_ok=True)

    def save_ignored(self):
        ignored = ignored_changes(self.work, self.classifier, self.delta)
        self.shown = sorted(p for p in ignored if not self.classifier.unity_generated(p))
        self.publishable = {p: value for p, value in self.delta.items() if p not in ignored}
        archive(self.work.checkout, self.work.dir / 'ignored', [p for p in self.shown if self.delta[p][0]])

    def list_ignored(self):
        put(self.work.dir / 'ignored.changed', b''.join(
            os.fsencode(p).replace(b'\n', b'?') + (b'' if self.delta[p][0] else b' (deleted)') + b'\n'
            for p in self.shown))

    def save_copies(self):
        archive(self.work.checkout, self.work.dir / 'reverted', [p for p, (a, _) in self.publishable.items() if a])

    def save_patch(self, patch_name):
        self.before = self.evidence.snapshot(self.work.baseline, [p for p, (_, b) in self.publishable.items() if b])
        changed = [p for p, (a, _) in self.publishable.items() if a]
        self.check_readable(changed)
        self.after = self.evidence.snapshot(self.work.checkout, changed)
        put(self.work.dir / patch_name, self.evidence.diff(self.before, self.after))

    def list_changes(self):
        put(self.work.dir / 'changes.txt', listing(self.publishable))

    def check_readable(self, paths):
        root = self.work.checkout
        unreadable = [p for p in paths if not os.path.islink(root / p) and not os.access(root / p, os.R_OK)]
        if unreadable:
            raise WorkspaceError('cannot read ' + ', '.join(unreadable))

    def check_submodules(self):
        for rel, head in zip(self.projects[1:], self.heads[1:]):
            proc = subprocess.run(['git', f'--git-dir={self.work.checkout / rel / GIT_NAME}', 'rev-parse', '-q',
                                   '--verify', 'HEAD'], stdout=subprocess.PIPE)
            if proc.returncode != 0 or proc.stdout.decode().strip() != head:
                raise WorkspaceError(f'the child changed the commit of submodule {rel}; a submodule commit cannot be '
                                     f'published (see {self.work.checkout / rel})')

    def check_protected(self):
        names = protected_names()
        held = sorted(p for p in self.publishable if any(folded(part) in names for part in p.split('/')))
        if held:
            raise WorkspaceError('the child changed protected agent config paths, so nothing was published: '
                                 + ', '.join(p.replace('\n', '?') for p in held)
                                 + '. Review them in the checkout. Copy what you want by hand, or discard the round.')

    def check_links(self):
        for path, (after_kind, before_kind) in self.publishable.items():
            if after_kind == 'link':
                target = os.readlink(self.work.checkout / path)
                if escapes(path, target):
                    raise WorkspaceError(f'new symlink points outside the repo or into .git: {path} -> {target}')

    def conflicts(self):
        removed = {p for p, (_, before_kind) in self.publishable.items() if before_kind}
        names_cache, kinds_cache = {}, {}
        found, refused = [], []
        for path in sorted(self.publishable):
            target = self.work.source / path
            if not real_parents(self.work.source, path, removed, kinds_cache):
                found.append(path)
                continue
            if target.parent not in names_cache:
                names_cache[target.parent] = list_names(target.parent)
            names = names_cache[target.parent]
            parent = path.rpartition('/')[0]
            if names is None:
                found.append(path)
            elif path in removed:
                if target.name not in names or not same_leaf(target, self.work.baseline / path):
                    found.append(path)
                elif locked(target):
                    refused.append(path)
            elif target.name in names:
                if not (is_dir(target) and is_dir(self.work.baseline / path)):
                    found.append(path)
            elif any(folded(n) == folded(target.name) and join(parent, n) not in removed for n in names):
                found.append(path)
        if refused:
            raise WorkspaceError('these files are immutable or have an ACL: ' + ', '.join(refused))
        return found


def real_parents(root, path, removed, cache):
    for parent in Path(path).parents:
        rel = str(parent)
        if rel == '.' or rel in removed:
            continue
        if rel not in cache:
            cache[rel] = kind(lstat(root / rel))
        if cache[rel] not in ('dir', None):
            return False
    return True


def list_names(directory):
    try:
        return os.listdir(directory)
    except (FileNotFoundError, NotADirectoryError):
        return []
    except OSError:
        return None


def escapes(path, target):
    if target.startswith('/'):
        return True
    parts = []
    for part in (Path(path).parent / target).parts:
        if part.lower() == GIT_NAME:
            return True
        if part != '..':
            parts.append(part)
        elif not parts:
            return True
        else:
            parts.pop()
    return False


class Manifest:
    def __init__(self, path):
        self.fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        self.path = path
        fsync_dir(path.parent)

    def add(self, **entry):
        os.write(self.fd, json.dumps(entry, sort_keys=True).encode() + b'\n')
        os.fsync(self.fd)

    def close(self):
        os.close(self.fd)


class Install:
    def __init__(self, work, delta):
        self.work = work
        self.delta = delta
        self.done = []
        self.displaced = {}
        self.outside = []
        self.count = 0
        self.token = uuid.uuid4().hex
        work.journal.mkdir(PRIVATE_MODE)
        self.journal_device = os.stat(work.journal).st_dev
        self.manifest = Manifest(work.journal / MANIFEST)

    def spot(self, target):
        self.count += 1
        if os.stat(target.parent).st_dev == self.journal_device:
            return self.work.journal / str(self.count)
        spot = target.parent / f'{TEMP_PREFIX}{self.token}-{self.count}'
        self.outside.append(spot)
        return spot

    def run(self):
        items = sorted(self.delta.items())
        try:
            for path, (after_kind, before_kind) in items:
                if before_kind:
                    self.displace(path)
                    if after_kind:
                        self.place(path)
            for path, (after_kind, before_kind) in reversed(items):
                if before_kind and not after_kind:
                    self.prune(path)
            for path, (after_kind, before_kind) in items:
                if after_kind and not before_kind:
                    self.place(path)
        except BaseException:
            with signals_held():
                self.rollback()
            raise
        finally:
            self.manifest.close()

    def displace(self, path):
        target = self.work.source / path
        spot = self.spot(target)
        with signals_held():
            self.manifest.add(action='displaced', path=path, spot=os.fspath(spot))
            os.rename(target, spot)
            self.done.append(('displaced', target, spot))
        if not same_leaf(spot, self.work.baseline / path):
            raise Conflict([path])
        self.displaced[path] = dict(spot=os.fspath(spot), **leaf_identity(os.lstat(spot)))

    def place(self, path):
        target, candidate = self.work.source / path, self.work.checkout / path
        self.make_parents(target.parent)
        try:
            if os.path.islink(candidate):
                self.place_link(path, target, os.readlink(candidate))
            else:
                self.place_file(path, target, candidate)
        except FileExistsError:
            raise Conflict([path]) from None

    def place_link(self, path, target, link):
        temp = self.spot(target)
        with signals_held():
            self.manifest.add(action='temp', path=path, spot=os.fspath(temp))
        os.symlink(link, temp)
        try:
            self.link_placed(path, target, temp, 'link', link_hash(link))
        finally:
            temp.unlink(missing_ok=True)

    def place_file(self, path, target, candidate):
        temp = self.spot(target)
        with signals_held():
            self.manifest.add(action='temp', path=path, spot=os.fspath(temp))
        try:
            copy_entry(candidate, temp)
            clear_locks(temp)
            self.link_placed(path, target, temp, 'file', file_hash(temp))
        finally:
            if os.path.lexists(temp):
                os.unlink(temp)

    def link_placed(self, path, target, temp, found, digest):
        info = os.lstat(temp)
        record = dict(action='placed', path=path, kind=found, hash=digest, spot=os.fspath(temp),
                      undo_spot=os.fspath(temp.with_name(temp.name + '-undo')),
                      metadata=leaf_metadata(temp, info), **leaf_identity(info))
        if path in self.displaced:
            record['original'] = self.displaced[path]
        with signals_held():
            self.manifest.add(**record)
            os.link(temp, target, follow_symlinks=False)
            self.done.append(('placed', target, record))

    def make_parents(self, directory):
        if directory == self.work.source or is_dir(directory):
            return
        self.make_parents(directory.parent)
        with signals_held():
            try:
                self.work.make_repo_dir(directory)
            except FileExistsError:
                if is_dir(directory):
                    return
                raise Conflict([str(directory.relative_to(self.work.source))]) from None
            self.manifest.add(action='made', path=os.fspath(directory.relative_to(self.work.source)))
            self.done.append(('made', directory, None))

    def prune(self, path):
        rel = Path(path).parent
        while rel.parts:
            if rel.name in (list_names(self.work.checkout / rel.parent) or []) and is_dir(self.work.checkout / rel):
                return
            with signals_held():
                self.manifest.add(action='removed', path=os.fspath(rel))
                try:
                    os.rmdir(self.work.source / rel)
                except OSError:
                    return
                self.done.append(('removed', self.work.source / rel, None))
            rel = rel.parent

    def rollback(self):
        stuck = []
        for action, target, extra in reversed(self.done):
            if str(target) in stuck:
                continue
            try:
                if action == 'placed':
                    undo_placed(self.work, extra, target)
                elif action == 'made':
                    os.rmdir(target)
                elif action == 'removed':
                    self.work.make_repo_dir(target)
                elif action == 'displaced':
                    rename_exclusive(extra, target)
            except (OSError, Unrestorable):
                stuck.append(str(target))
        if stuck:
            note(f'ERROR: could not undo the partial publish of: {", ".join(stuck)}; the originals are in '
                 f'{self.work.journal}; run impl workspace {self.work.stage.name} recover')
        elif set(os.listdir(self.work.journal)) <= {MANIFEST, STAGE_PROJECTION}:
            clear_journal_files(self.work)

    def cleanup(self):
        for spot in self.outside:
            if os.path.lexists(spot):
                os.unlink(spot)


def best_effort(action, warning):
    try:
        action()
    except Exception as error:
        note(f'WARNING: {warning}: {error}')


def stage_projection(work, current):
    accepted_file = work.stage / 'accepted.json'
    accepted = read_json(accepted_file, {})
    rough = []
    for path in sorted(current.before.keys() | current.after.keys()):
        before, after = current.before.get(path), current.after.get(path)
        if path not in accepted:
            accepted[path] = dict(base=before, net=after)
        elif accepted[path]['net'] == before:
            accepted[path]['net'] = after
        else:
            try:
                accepted[path]['net'] = current.evidence.merge(accepted[path]['net'], before, after)
            except (WorkspaceError, subprocess.CalledProcessError):
                accepted[path]['net'] = after
                rough.append(path)
    accepted = {p: v for p, v in accepted.items() if v['base'] != v['net']}
    patch = current.evidence.diff({p: v['base'] for p, v in accepted.items() if v['base']},
                                  {p: v['net'] for p, v in accepted.items() if v['net']})
    return patch, accepted, rough


def prepare_stage_projection(work, current):
    work.projection.mkdir(PRIVATE_MODE)
    fsync_dir(work.journal)
    try:
        patch, accepted, rough = stage_projection(work, current)
    except Exception as error:
        put(work.projection / 'incomplete', os.fsencode(describe(error)) + b'\n', durable=True)
        return
    put(work.projection / 'changes.patch', patch, durable=True)
    put(work.projection / 'changes.txt', listing(accepted), durable=True)
    put(work.projection / 'accepted.json', json.dumps(accepted, sort_keys=True).encode(), durable=True)
    put(work.projection / 'rough.json', json.dumps(rough).encode(), durable=True)


def apply_stage_projection(work):
    if (work.projection / 'applied').is_file():
        return
    incomplete = work.projection / 'incomplete'
    if incomplete.is_file():
        mark_stage_incomplete(work, os.fsdecode(incomplete.read_bytes()).removesuffix('\n'))
    else:
        for name in ('changes.patch', 'changes.txt', 'accepted.json'):
            put(work.stage / name, (work.projection / name).read_bytes(), durable=True)
        warn_rough_stage_paths(work)
    put(work.projection / 'applied', b'\n', durable=True)


def warn_rough_stage_paths(work):
    rough = read_json(work.projection / 'rough.json')
    for path in rough:
        note(f'WARNING: {work.stage / "changes.patch"} shows {path} with edits made outside this stage; '
             f'{work.dir / "changes.patch"} is exact')


def live_entry(parent, name, names):
    try:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return None
    directory = os.fstat(parent)
    identity = (directory.st_dev, directory.st_ino)
    # A successful lookup can match different spelling on a case-insensitive volume.
    if identity not in names:
        names[identity] = set(os.listdir(parent))
    return info if name in names[identity] else None


def file_version(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def live_leaf(evidence, root, path, names):
    parent = os.dup(root)
    try:
        parts = path.split('/')
        for name in parts[:-1]:
            if kind(live_entry(parent, name, names)) != 'dir':
                return None
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            os.close(parent)
            parent = child
        name = parts[-1]
        info = live_entry(parent, name, names)
        found = kind(info)
        if found in (None, 'dir'):
            return None
        if found == 'special':
            raise WorkspaceError(f'current {path!r} is a special file')
        changed = f'current {path!r} changed while making the patch; retry'
        if found == 'link':
            mode = LINK_MODE
            oid = evidence.blob(os.fsencode(os.readlink(name, dir_fd=parent)))
        else:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            with os.fdopen(fd, 'rb') as stream:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode):
                    raise WorkspaceError(changed)
                oid = evidence.blob(stdin=stream)
            mode = EXEC_MODE if info.st_mode & stat.S_IXUSR else FILE_MODE
        after = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if file_version(info) != file_version(after):
            raise WorkspaceError(changed)
        return [mode, oid]
    except OSError as error:
        raise WorkspaceError(f'could not read current {path!r}: {describe(error)}') from error
    finally:
        os.close(parent)


def live_basis(stage, evidence, oid_length, unavailable):
    try:
        accepted = read_json(stage / 'accepted.json')
    except ValueError as error:
        raise WorkspaceError(unavailable) from error
    names = protected_names()
    if not isinstance(accepted, dict):
        raise WorkspaceError(unavailable)
    before, oids = {}, set()
    for path, values in accepted.items():
        if any(part in ('', '.', '..') or '\0' in part or folded(part) in names for part in path.split('/')):
            raise WorkspaceError(unavailable)
        if not isinstance(values, dict) or set(values) != {'base', 'net'} or values['base'] == values['net']:
            raise WorkspaceError(unavailable)
        for value in (values['base'], values['net']):
            if value is None:
                continue
            if not isinstance(value, list) or len(value) != 2 or value[0] not in (FILE_MODE, EXEC_MODE, LINK_MODE):
                raise WorkspaceError(unavailable)
            oid = value[1]
            if not isinstance(oid, str) or len(oid) != oid_length or any(c not in '0123456789abcdef' for c in oid):
                raise WorkspaceError(unavailable)
            oids.add(oid)
        if values['base'] is not None:
            before[path] = values['base']
    if listing(accepted) != (stage / 'changes.txt').read_bytes():
        raise WorkspaceError(unavailable)
    if oids:
        queries = ('\n'.join(sorted(oids)) + '\n').encode()
        if evidence.git('cat-file', '--batch-check=%(objecttype)', data=queries) != b'blob\n' * len(oids):
            raise WorkspaceError(unavailable)
    return accepted, before


def live_changes(work):
    stage = work.stage
    saved = stage / 'evidence.git'
    objects = saved / 'objects'
    unavailable = ('published stage evidence is missing, incomplete or invalid; '
                   f'use impl changes {stage.name} or the saved round patches')
    if (lstat(stage / STAGE_INCOMPLETE) is not None or not is_dir(saved) or not is_dir(objects)
            or any(kind(lstat(stage / name)) != 'file' for name in ('accepted.json', 'changes.txt', 'changes.patch'))):
        raise WorkspaceError(unavailable)
    try:
        object_format = git_text(f'--git-dir={saved}', 'rev-parse', '--show-object-format')
        oid_length = {'sha1': 40, 'sha256': 64}[object_format]
    except (KeyError, subprocess.CalledProcessError) as error:
        raise WorkspaceError(unavailable) from error
    with tempfile.TemporaryDirectory(prefix=TEMP_PREFIX, dir=stage) as temp:
        scratch = Path(temp)
        evidence = Evidence(scratch, object_format)
        # Keep the alternate path relative, including when the state path contains a newline.
        (scratch / 'saved-objects').symlink_to(objects)
        (evidence.dir / 'objects' / 'info' / 'alternates').write_bytes(b'../../saved-objects\n')
        accepted, before = live_basis(stage, evidence, oid_length, unavailable)
        root = os.open(work.source, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        after, names = {}, {}
        try:
            for path in sorted(accepted):
                value = live_leaf(evidence, root, path, names)
                if value is not None:
                    after[path] = value
        finally:
            os.close(root)
        patch = evidence.diff(before, after)
        output = scratch / 'changes.live.patch'
        put(output, patch)
        os.replace(output, stage / output.name)
    note('\n--- Live changes on published paths (vs their saved baselines) ---')
    if patch:
        sys.stdout.buffer.write(listing(p for p in accepted if before.get(p) != after.get(p)))
    else:
        note('(no live changes)')


def publish(work, automatic=False):
    work.clear_journal()
    current = Round(work, strict=True)
    current.record('changes.patch', keep_copies=False)
    current.check_protected()
    current.check_submodules()
    current.check_links()
    conflicts = current.conflicts()
    install = None
    if not conflicts:
        install = Install(work, current.publishable)
        prepare_stage_projection(work, current)
        if automatic:
            put(work.projection / 'automatic', b'\n', durable=True)
            preview = work.dir / 'publish-summary.json'
            if preview.is_file():
                fsync_file(preview)
                os.replace(preview, work.projection / 'round-summary.json')
                fsync_dir(work.projection)
        fsync_dir(work.dir)
        try:
            install.run()
        except Conflict as conflict:
            conflicts = conflict.paths
    if conflicts:
        put(work.dir / 'conflicts', listing(conflicts))
        work.set_disposition('retained')
        result = 'publish rollback needs recovery' if (work.journal / MANIFEST).exists() else 'nothing was published'
        note(f'ERROR: the repo changed during the round, so {result}. Changed paths:')
        for path in conflicts:
            note(f'  {path}')
        return
    work.set_disposition('published')
    install.cleanup()
    apply_stage_projection(work)


def mark_stage_incomplete(work, reason):
    marker = work.stage / STAGE_INCOMPLETE
    note(f'WARNING: could not update {work.stage / "changes.patch"}; the round patches are the record: {reason}')
    line = os.fsencode(f'round {work.number()}: {reason}\n')
    saved = read_bytes(marker)
    if not saved.startswith(line) and b'\n' + line not in saved:
        put(marker, saved + line, durable=True)


def discard(work, force=False):
    work.clear_journal()
    try:
        Round(work, strict=True).record('reverted.patch', keep_copies=True)
    except (WorkspaceError, OSError, subprocess.CalledProcessError) as error:
        missing = error.missing if isinstance(error, EvidenceError) else evidence_names('reverted.patch', True)
        reason = describe(error)
        if not force:
            work.set_disposition('refused')
            sys.exit(f'ERROR: could not save the discarded changes of round {work.number()}: {reason}; '
                     f'the workspace is kept')
        note(f'WARNING: discarded round {work.number()} without saving {", ".join(missing)}: {reason}')
        work.mark_incomplete(f'not saved: {", ".join(missing)}: {reason}')
    aside = work.set_aside()
    work.set_disposition('discarded')
    for path in (aside, work.baseline, work.meta_root, work.journal):
        if path:
            best_effort(lambda path=path: remove_tree(path), f'discarded, but could not remove {path}')


def hold(work):
    try:
        Round(work, strict=True).record('changes.patch', keep_copies=False)
    except (WorkspaceError, OSError, subprocess.CalledProcessError) as error:
        reason = describe(error)
        note(f'WARNING: {work.dir / "changes.patch"} is incomplete: {reason}')
        work.mark_incomplete(reason)
    work.set_disposition('retained')


def change_label(path, after_kind, before_kind, ignored):
    label = path.replace('\n', '?')
    if not after_kind:
        label += ' (deleted)'
    elif not before_kind:
        label += ' (new)'
    if path in ignored:
        label += ' (ignored, not published)'
    return label


def status(work):
    if not os.path.lexists(work.state_file):
        note('  (unknown: the round has no workspace record)')
        return
    state = read_state(work)
    classifier = Classifier(work, state['projects'])
    delta = changes(work, classifier, set(state['generated']), state['mark'], strict=False)
    ignored = ignored_changes(work, classifier, delta)
    for path, (after_kind, before_kind) in sorted(delta.items()):
        note('  ' + change_label(path, after_kind, before_kind, ignored))
    if not delta:
        note('  (none)')


class Unrestorable(Exception):
    def __init__(self, path, reason):
        super().__init__(f'{path}: {reason}')
        self.path = path
        self.reason = reason


def manifest_records(work):
    manifest = work.journal / MANIFEST
    lines = manifest.read_bytes().split(b'\n')
    records = []
    for number, line in enumerate(lines, 1):
        if not line.strip():
            continue
        try:
            record = json.loads(line)
        except ValueError:
            if number == len(lines):
                break
            raise WorkspaceError(f'{manifest} line {number} is not valid') from None
        if not isinstance(record, dict):
            raise WorkspaceError(f'{manifest} line {number} is not valid')
        records.append(record)
    return records


def repo_target(work, record):
    path = record.get('path')
    if not isinstance(path, str) or not path or path.startswith('/') or any(
            part in ('', '.', '..') for part in path.split('/')):
        raise Unrestorable(str(path), 'the manifest entry is not valid')
    for parent in Path(path).parents:
        if str(parent) != '.' and kind(lstat(work.source / parent)) not in ('dir', None):
            raise Unrestorable(path, f'{parent} is no longer a folder')
    return work.source / path


def own_spot(work, target, recorded, *, undo=False):
    if not isinstance(recorded, str):
        return None
    spot = Path(recorded)
    home = os.path.realpath(spot.parent)
    name = spot.name.removesuffix('-undo') if undo else spot.name
    if undo and name == spot.name:
        return None
    if home == os.path.realpath(work.journal) and name.isdigit():
        return spot
    if home == os.path.realpath(target.parent) and name.startswith(TEMP_PREFIX):
        return spot
    return None


def leaf_hash(path, found):
    return link_hash(os.readlink(path)) if found == 'link' else file_hash(path)


def leaf_identity(info):
    return dict(dev=info.st_dev, ino=info.st_ino, birth=info.st_birthtime)


def xattr_digests(path):
    size = LIBC.listxattr(path, None, 0, XATTR_NOFOLLOW)
    if size < 0 and ctypes.get_errno() in NOT_SUPPORTED:
        return {}
    if not checked_native(size, path):
        return {}
    names = ctypes.create_string_buffer(size)
    read = checked_native(LIBC.listxattr(path, names, size, XATTR_NOFOLLOW), path)
    return {os.fsdecode(name): xattr_digest(path, name) for name in names.raw[:read].split(b'\0') if name}


def xattr_digest(path, name):
    size = checked_native(LIBC.getxattr(path, name, None, 0, 0, XATTR_NOFOLLOW), path)
    digest = hashlib.sha256()
    if size:
        # Only Darwin resource forks accept a nonzero read offset.
        if name == XATTR_RESOURCE_FORK and size > 1 << 32:
            raise OSError(errno.EFBIG, 'resource fork exceeds the xattr API offset range', os.fsdecode(path))
        chunk_size = min(size, 1 << 20) if name == XATTR_RESOURCE_FORK else size
        chunk = ctypes.create_string_buffer(chunk_size)
        for offset in range(0, size, chunk_size):
            expected = min(size - offset, chunk_size)
            read = checked_native(LIBC.getxattr(path, name, chunk, expected, offset, XATTR_NOFOLLOW), path)
            if read != expected:
                raise OSError(errno.EIO, 'extended attribute changed while it was read', os.fsdecode(path))
            digest.update(chunk.raw[:read])
    return digest.hexdigest()


def acl_digest(path):
    acl = LIBC.acl_get_link_np(path, ACL_TYPE_EXTENDED)
    if not acl:
        if ctypes.get_errno() in NOT_SUPPORTED or ctypes.get_errno() == errno.ENOENT:
            return None
        checked_native(-1, path)
    try:
        size = checked_native(LIBC.acl_size(acl), path)
        data = ctypes.create_string_buffer(size)
        read = checked_native(LIBC.acl_copy_ext(data, acl, size), path)
        return hashlib.sha256(data.raw[:read]).hexdigest()
    finally:
        LIBC.acl_free(acl)


def leaf_metadata(path, info):
    # Link and rename change ctime. Mode, owner, flags and mtime survive both.
    encoded = os.fsencode(path)
    return dict(mode=stat.S_IMODE(info.st_mode), uid=info.st_uid, gid=info.st_gid,
                flags=info.st_flags, mtime_ns=info.st_mtime_ns,
                xattrs=xattr_digests(encoded), acl=acl_digest(encoded))


def matches_placed(record, path, info):
    found = leaf(info)
    if found is None or found != record.get('kind'):
        return False
    if any(record.get(key, value) != value for key, value in leaf_identity(info).items()):
        return False
    if 'metadata' in record and record['metadata'] != leaf_metadata(path, info):
        return False
    after = lstat(path) if leaf_hash(path, found) == record.get('hash') else None
    return after is not None and file_version(info) == file_version(after)


def original_restored(work, record, target, info):
    original = record.get('original')
    if not isinstance(original, dict) or info is None:
        return False
    spot = own_spot(work, target, original.get('spot'))
    return spot is not None and lstat(spot) is None and all(
        original.get(key) == value for key, value in leaf_identity(info).items())


def drop_spot(work, record, target):
    spot = own_spot(work, target, record.get('spot'))
    if spot and os.path.lexists(spot):
        os.unlink(spot)


def undo_temp(work, record, target):
    drop_spot(work, record, target)


def undo_placed(work, record, target):
    drop_spot(work, record, target)
    changed = Unrestorable(record['path'], 'it changed after the publish stopped')
    info = lstat(target)
    if 'undo_spot' in record:
        spot = own_spot(work, target, record['undo_spot'], undo=True)
        if spot is None:
            raise Unrestorable(record['path'], 'the manifest entry is not valid')
        captured = lstat(spot)
        if captured is None:
            if info is None or original_restored(work, record, target, info):
                return None
            if not matches_placed(record, target, info):
                raise changed
            # Capture the directory entry before removing it. An editor can still replace
            # the path after the first check, so validate the actual captured entry again.
            rename_exclusive(target, spot)
            captured = os.lstat(spot)
        try:
            if not matches_placed(record, spot, captured):
                raise changed
        except (OSError, Unrestorable):
            try:
                rename_exclusive(spot, target)
            except FileExistsError:
                raise Unrestorable(record['path'], f'a concurrent edit is also saved at {spot}') from None
            raise
        os.unlink(spot)
    else:
        # Older journals did not reserve a path for the rollback copy.
        if info is None:
            return None
        if not matches_placed(record, target, info):
            raise changed
        os.unlink(target)
    return f'removed the published copy: {record["path"]}'


def undo_displaced(work, record, target):
    spot = own_spot(work, target, record.get('spot'))
    if spot is None:
        raise Unrestorable(record['path'], 'the manifest entry is not valid')
    if not os.path.lexists(spot):
        return None
    try:
        rename_exclusive(spot, target)
    except FileExistsError:
        raise Unrestorable(record['path'], 'the repo path is in use') from None
    return f'restored: {record["path"]}'


def undo_made(work, record, target):
    try:
        os.rmdir(target)
    except OSError:
        return None
    return f'removed the new folder: {record["path"]}'


def undo_removed(work, record, target):
    if is_dir(target):
        return None
    if os.path.lexists(target):
        raise Unrestorable(record['path'], 'a file is where a folder was')
    work.make_repo_dir(target)
    return f'restored the folder: {record["path"]}'


UNDO = dict(temp=undo_temp, placed=undo_placed, displaced=undo_displaced, made=undo_made, removed=undo_removed)


def undo(work, record):
    handler = UNDO.get(record.get('action'))
    target = repo_target(work, record)
    if handler is None:
        raise Unrestorable(record['path'], 'the manifest entry is not valid')
    try:
        return handler(work, record, target)
    except OSError as error:
        raise Unrestorable(record['path'], describe(error)) from error


def pending_line(work, record):
    path = str(record.get('path'))
    if record.get('action') == 'displaced':
        return f'  {path} (the original is in {record.get("spot")})'
    if record.get('action') == 'placed':
        return f'  {path} (the published copy is still in the repo)'
    return f'  {path} (folder)'


def refuse_recover(work, error, pending):
    note(f'ERROR: recover stopped at {error.path}: {error.reason}. It changed nothing more.')
    note('Not restored:')
    for record in pending:
        if record.get('action') != 'temp':
            note(pending_line(work, record))
    note(f'The journal stays at {work.journal}. Fix the first path by hand, then run '
         f'impl workspace {work.stage.name} recover again.')
    sys.exit(RECOVER_REFUSED)


def replay(work, records):
    for index in range(len(records) - 1, -1, -1):
        try:
            message = undo(work, records[index])
        except Unrestorable as error:
            refuse_recover(work, error, records[index::-1])
        if message:
            note(message)


def drop_publish_leftovers(work, records):
    for record in records:
        if record.get('action') in ('temp', 'placed', 'displaced') and isinstance(record.get('path'), str):
            target = work.source / record['path']
            spot = own_spot(work, target, record.get('spot'))
            if spot and spot.name.startswith(TEMP_PREFIX) and os.path.lexists(spot):
                os.unlink(spot)
    note(f'round {work.number()} was already published; removed what its publish left behind')


def clear_journal_files(work):
    for name in sorted(os.listdir(work.journal), key=lambda name: name == MANIFEST):
        remove_tree(work.journal / name)
    os.rmdir(work.journal)


def refuse_old_journal(work, names):
    note(f'ERROR: {work.journal} has no manifest. An older impl made it, so impl cannot tell where its files belong.')
    note('Put these files back into the repo by hand, then delete them:')
    for name in names:
        note(f'  {work.journal / name}')
    sys.exit(RECOVER_REFUSED)


def recover_stage_projection(work):
    if work.projection.is_dir():
        apply_stage_projection(work)
        return
    # Old journals prove that the repo publish committed, but do not contain
    # a projection to replay. Keep the exact round patch authoritative unless
    # the old publisher already saved its final stage summary.
    try:
        summary = read_json(work.stage / 'summary.json', {})
    except (OSError, ValueError):
        summary = {}
    rounds = summary.get('rounds') if isinstance(summary, dict) else None
    if not (isinstance(rounds, list) and rounds and str(rounds[-1]) == work.number()
            and summary.get('disposition') == 'published'):
        mark_stage_incomplete(work, 'the older publish journal has no saved stage projection')


def recover(work):
    names = sorted(os.listdir(work.journal)) if is_dir(work.journal) else []
    if not names:
        if os.path.lexists(work.journal):
            remove_tree(work.journal)
        note(f'round {work.number()} has no unfinished publish')
        return
    if MANIFEST not in names:
        refuse_old_journal(work, names)
    records = manifest_records(work)
    if work.disposition() == 'published':
        recover_stage_projection(work)
        drop_publish_leftovers(work, records)
        return
    replay(work, records)
    clear_journal_files(work)


def finish_publish(work):
    if work.disposition() != 'published':
        raise WorkspaceError('cannot finish a publish that did not commit')
    if work.projection.is_dir() and not (work.projection / 'applied').is_file():
        raise WorkspaceError('the stage projection has not been applied')
    if (work.dir / 'resolved').is_file():
        fsync_file(work.dir / 'resolved')
    for directory in (work.dir, work.stage):
        fsync_file(directory / 'summary.json')
        fsync_dir(directory)
    retired_journal = work.dir / '.finished-publish-journal'
    rename_exclusive(work.journal, retired_journal)
    fsync_dir(work.dir)
    best_effort(lambda: remove_tree(retired_journal), 'published, but could not remove the publish journal')
    best_effort(work.remove_private, 'published, but could not remove the private workspace')


ACTIONS = {'seed': seed, 'publish': publish, 'discard': discard, 'hold': hold, 'status': status, 'recover': recover,
           'live-changes': live_changes, 'finish-publish': finish_publish}
NO_DISPOSITION = ('seed', 'status', 'recover', 'live-changes', 'finish-publish')


def main():
    map_signals()
    command, source, round_dir, *options = sys.argv[1:]
    force_discard = command == 'discard' and options == [FORCE]
    automatic_publish = command == 'publish' and options == ['--automatic']
    if options and not (force_discard or automatic_publish):
        sys.exit(f'round workspace: {command} does not take {" ".join(options)}')
    work = Workspace(source, round_dir, os.umask(PRIVATE_UMASK))
    if command not in ('status', 'live-changes'):
        work.clear_discarding()
    try:
        if force_discard:
            discard(work, force=True)
        elif automatic_publish:
            publish(work, automatic=True)
        else:
            ACTIONS[command](work)
    except (WorkspaceError, OSError, subprocess.CalledProcessError) as error:
        if command not in NO_DISPOSITION and not (work.dir / 'disposition').exists():
            work.set_disposition('refused')
        sys.exit(f'round workspace: {error}')
    except Interrupted as interrupted:
        print(f'round workspace: {command} stopped by signal {interrupted.signum}', file=sys.stderr, flush=True)
        sys.exit(128 + interrupted.signum)
    except KeyboardInterrupt:
        print(f'round workspace: {command} stopped by Ctrl-C', file=sys.stderr, flush=True)
        sys.exit(128 + signal.SIGINT)


if __name__ == '__main__':
    main()
