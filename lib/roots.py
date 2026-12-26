import os
from pathlib import Path
import stat
import sys
import tempfile


def fail(message, code=2):
    print(f'ai: {message}', file=sys.stderr)
    return code


def parse_root_line(raw_line, home_dir):
    line = raw_line.rstrip('\r\n').strip()
    if not line or line.startswith('#'):
        return None
    if line == '~' or line.startswith('~/'):
        line = home_dir + line[1:]
    while len(line) > 1 and line.endswith('/'):
        line = line[:-1]
    if not line.startswith('/') or line == '/':
        return None
    return line


def is_clean_path(path_value):
    return bool(path_value) and all(ord(ch) > 31 and ord(ch) != 127 for ch in path_value)


def normalize_input_dir(raw_dir, home_dir):
    if not raw_dir:
        return None
    if raw_dir == '~' or raw_dir.startswith('~/'):
        expanded = home_dir + raw_dir[1:]
    else:
        expanded = raw_dir
    if not os.path.isabs(expanded):
        expanded = os.path.join(os.getcwd(), expanded)
    return os.path.normpath(expanded)


def check_roots_file(roots_file):
    if os.path.islink(roots_file):
        raise ValueError(f'roots file is a symlink, refusing it: {roots_file}')
    if os.path.exists(roots_file):
        st = os.lstat(roots_file)
        if not stat.S_ISREG(st.st_mode):
            raise ValueError(f'roots path is not a regular file: {roots_file}')


def read_roots_content(roots_file):
    check_roots_file(roots_file)
    try:
        with open(roots_file, 'r', encoding='utf-8') as handle:
            content = handle.read()
        mode = stat.S_IMODE(os.stat(roots_file).st_mode) or 0o600
        return content, mode
    except FileNotFoundError:
        return None, 0o600


def write_atomic(roots_file, content, mode):
    parent = os.path.dirname(roots_file) or '.'
    os.makedirs(parent, mode=0o700, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix='.roots-', dir=parent)
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, 'w', encoding='utf-8') as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, roots_file)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def resolved_roots(content, home_dir):
    seen = set()
    result = []
    for raw_line in content.splitlines():
        parsed = parse_root_line(raw_line, home_dir)
        if not parsed:
            continue
        if not os.path.isdir(parsed):
            continue
        real = os.path.realpath(parsed)
        if real != '/' and real not in seen:
            seen.add(real)
            result.append(real)
    return result


def cmd_list(roots_file, home_dir):
    content, _ = read_roots_content(roots_file)
    if content is None:
        return 0
    for root in resolved_roots(content, home_dir):
        print(root)
    return 0


def cmd_add(roots_file, home_dir, target):
    expanded = normalize_input_dir(target, home_dir)
    if not expanded or not is_clean_path(expanded) or not os.path.isdir(expanded):
        return fail(f'not a directory: {target}')
    real = os.path.realpath(expanded)
    if real == '/' or not is_clean_path(real):
        return fail('refusing to add / or a path with control characters to the workspace allowlist')
    content, mode = read_roots_content(roots_file)
    if content is None:
        write_atomic(roots_file, real + '\n', 0o600)
        print(real)
        return 0
    if real not in resolved_roots(content, home_dir):
        newline = '\r\n' if '\r\n' in content else '\n'
        prefix = ''
        if content and not content.endswith('\n'):
            prefix = '\n' if content.endswith('\r') else newline
        write_atomic(roots_file, content + prefix + real + newline, mode)
    print(real)
    return 0


def cmd_remove(roots_file, home_dir, target):
    expanded = normalize_input_dir(target, home_dir)
    if not expanded or not is_clean_path(expanded):
        return fail(f'invalid root path: {target}')
    real_target = os.path.realpath(expanded) if os.path.exists(expanded) else expanded
    if real_target == '/':
        return fail('refusing to remove /')
    content, mode = read_roots_content(roots_file)
    if content is None:
        return 0
    kept = []
    removed = False
    for segment in content.splitlines(keepends=True):
        parsed = parse_root_line(segment, home_dir)
        if parsed is None:
            kept.append(segment)
            continue
        candidate_real = os.path.realpath(parsed) if os.path.exists(parsed) else parsed
        if candidate_real == real_target or parsed == real_target or parsed == expanded:
            removed = True
            continue
        kept.append(segment)
    if not removed:
        return 0
    next_content = ''.join(kept)
    if next_content and not next_content.endswith('\n'):
        newline = '\r\n' if '\r\n' in content else '\n'
        next_content += '\n' if next_content.endswith('\r') else newline
    write_atomic(roots_file, next_content, mode)
    return 0


def main(args):
    home_dir = os.environ.get('HOME') or str(Path.home())
    roots_file = os.environ.get('AI_ORCHESTRATOR_ROOTS_FILE') or os.path.join(home_dir, '.config', 'deepseek-impl', 'roots')
    if not os.path.isabs(roots_file):
        roots_file = os.path.join(os.getcwd(), roots_file)
    if not args or args[0] == 'list':
        if len(args) > 1:
            return fail('usage: ai roots list')
        return cmd_list(roots_file, home_dir)
    if args[0] == 'add':
        if len(args) != 2:
            return fail('usage: ai roots add <dir>')
        return cmd_add(roots_file, home_dir, args[1])
    if args[0] == 'remove':
        if len(args) != 2:
            return fail('usage: ai roots remove <dir>')
        return cmd_remove(roots_file, home_dir, args[1])
    return fail(f'unknown roots command: {args[0]} (use list, add or remove)')


if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv[1:]))
    except (ValueError, OSError) as err:
        sys.exit(fail(str(err)))
