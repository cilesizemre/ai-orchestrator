"""Forward provider streams while masking configured credential literals."""

import json
import os
import re
import select
import subprocess


_READ_SIZE = 32 * 1024
_EXIT_POLL_SECONDS = 0.1
_MAX_JSON_PREFIX = 256
_JSON_PUNCTUATION = re.compile(rb'["{}\[\],:]')
_STRING_DELIMITER = re.compile(rb'\\[\s\S]?|"')
_JSON_ESCAPE = re.compile(rb'\\(?:u[0-9a-fA-F]{0,4}|[\s\S])?')
_CREDITS_HINT = b'__impl_claude_credits'
_PUBLIC_KEYS = frozenset(b'''
    type subtype error is_error result api_error_status api_error_code session_id
    modelUsage total_cost_usd num_turns duration_ms inputTokens outputTokens
    cacheReadInputTokens cacheCreationInputTokens permission_denials tool_name
    tool_input command file_path path
'''.split()) | {_CREDITS_HINT}
_PUBLIC_VALUES = {
    b'type': (b'result', b'system', b'assistant', b'user', b'stream_event'),
    b'subtype': (b'success', b'error_during_execution', b'error_max_turns', b'error_max_budget_usd'),
    b'error': (b'authentication_failed',),
}
_PUBLIC_RESULT_PREFIXES = tuple(prefix.encode() for prefix in (
    'Claude AI usage limit reached', "You've hit your limit", "You've hit your usage limit",
    'You’ve hit your limit', 'You’ve hit your usage limit', 'Invalid API key',
    'OAuth token has expired', 'OAuth token revoked', 'Failed to authenticate', 'Not logged in',
    'Authentication Fails', 'Insufficient Balance', 'API Error: 401', 'API Error: 402', 'API Error: 429',
))
_MODEL_ID_BYTES = re.compile(rb'[a-zA-Z0-9.\[\]_-]*')


class _Redactions:
    def __init__(self, secrets, *, json_variants=True):
        variants = {
            form.encode('utf-8')
            for secret in secrets if secret
            for form in ((secret, json.dumps(secret, ensure_ascii=False)[1:-1], json.dumps(secret)[1:-1])
                         if json_variants else (secret,))
        }
        self.patterns = sorted(variants, key=lambda value: (-len(value), value))
        self.matcher = re.compile(b'|'.join(re.escape(value) for value in self.patterns)) if variants else None

    def pending_start(self, data):
        """Find a suffix that might become a credential in the next read."""
        end = len(data)
        pending = end
        for value in self.patterns:
            start = max(0, end - len(value) + 1)
            while start < pending:
                offset = data.find(value[:1], start, pending)
                if offset < 0:
                    break
                if value.startswith(data[offset:]):
                    pending = offset
                    break
                start = offset + 1
        return pending

    def consume(self, data, final=False):
        cutoff = len(data) if final else self.pending_start(data)
        output = bytearray()
        offset = 0
        for match in self.matcher.finditer(data):
            if match.start() >= cutoff:
                break
            output.extend(data[offset:match.start()])
            output.extend(b'***')
            offset = match.end()
        cutoff = max(cutoff, offset)
        output.extend(data[offset:cutoff])
        return output, data[cutoff:]


def _decode_string_fragment(data, final):
    """Decode all complete characters, retaining a split escape, surrogate pair, or UTF-8 tail."""
    end = len(data)
    if not final:
        last = previous = None
        for escape in _JSON_ESCAPE.finditer(data):
            previous, last = last, escape
        if last is not None and last.end() == end:
            unit = last.group()
            if unit == b'\\' or (unit.startswith(b'\\u') and len(unit) < 6):
                end = last.start()
                last = previous
        if last is not None and last.end() == end and re.fullmatch(rb'\\u[dD][89aAbB][0-9a-fA-F]{2}', last.group()):
            end = last.start()
    try:
        text = data[:end].decode()
    except UnicodeDecodeError as error:
        if final or error.reason != 'unexpected end of data':
            raise
        end = error.start
        text = data[:end].decode()
    return json.loads('"' + text + '"').encode('utf-8', 'surrogatepass'), data[end:]


class _JsonString:
    def __init__(self, redactions, field, is_key, model_key):
        self.redactions = redactions
        self.field = field
        self.is_key = is_key
        self.model_key = model_key
        self.public_values = _PUBLIC_KEYS if is_key else _PUBLIC_VALUES.get(field, ())
        self.public_prefixes = _PUBLIC_RESULT_PREFIXES if field == b'result' and not is_key else ()
        self.encoded = self.pending = b''
        self.after_slash = False
        self.public = None
        self.invalid = False
        self.check_credits = field == b'result' and not is_key
        self.raw_credits = self.masked_credits = False
        self.raw_tail = self.masked_tail = b''

    @property
    def credits_obscured(self):
        return not self.invalid and self.raw_credits and not self.masked_credits

    def track_credits(self, raw, masked):
        # Both windows only carry enough bytes to recognize a split word.
        raw = self.raw_tail + raw.lower()
        self.raw_credits = self.raw_credits or b'credits' in raw
        self.raw_tail = raw[-6:]
        masked = self.masked_tail + masked.lower()
        self.masked_credits = self.masked_credits or b'credits' in masked
        self.masked_tail = masked[-6:]

    def take(self, data, final):
        """Consume one fragment of a JSON string, and report its closing quote separately."""
        end = len(data)
        closed = False
        start = int(self.after_slash)
        self.after_slash = False
        for delimiter in _STRING_DELIMITER.finditer(data, start):
            if delimiter.group() == b'"':
                end = delimiter.start()
                closed = True
                break
            self.after_slash = delimiter.group() == b'\\'
        fragment = data[:end]
        raw = self.encoded + fragment
        try:
            if self.invalid:
                decoded = b''
            else:
                decoded, self.encoded = _decode_string_fragment(raw, closed or final)
        except (UnicodeError, ValueError):
            # Preserve a failure to parse without copying the invalid or potentially private bytes.
            decoded, self.encoded, self.invalid = b'', b'', True
            return b'\\?', end, closed
        masked = self.mask(decoded, closed or final)
        if self.check_credits:
            self.track_credits(decoded, masked)
        return masked, end, closed

    def mask(self, data, final):
        data = self.pending + data
        prefix = b''
        if self.model_key:
            if len(data) <= _MAX_JSON_PREFIX and _MODEL_ID_BYTES.fullmatch(data):
                if not final:
                    self.pending = data
                    return b''
                if data.startswith((b'claude-', b'deepseek')):
                    self.pending = b''
                    return data
            self.model_key = False
        if self.public_values or self.public_prefixes:
            if final and data in self.public_values:
                self.pending = b''
                if self.is_key and data == _CREDITS_HINT:
                    return b'__provider_ignored_credits'
                self.public = data
                return data
            if not final and (any(value.startswith(data) for value in self.public_values)
                              or any(value.startswith(data) for value in self.public_prefixes)):
                self.pending = data
                return b''
            prefix = next((value for value in self.public_prefixes if data.startswith(value)), b'')
            self.public_values = self.public_prefixes = ()
        masked, self.pending = self.redactions.consume(data[len(prefix):], final)
        text = (prefix + bytes(masked)).decode('utf-8', 'surrogatepass')
        return json.dumps(text)[1:-1].encode()


class _JsonOutput:
    """Mask string data incrementally without touching JSON booleans, numbers, or framing."""
    def __init__(self, redactions, plain):
        self.redactions = redactions
        self.plain = plain
        self.stack = []
        self.string = None
        self.line = None
        self.root_prefix = b''

    def consume(self, data, final=False):
        output = bytearray()
        data = self.root_prefix + data
        self.root_prefix = b''
        while data:
            if self.string is not None:
                masked, end, closed = self.string.take(data, final)
                output.extend(masked)
                if not closed:
                    break
                if self.string.is_key:
                    self.stack[-1][1] = self.string.public
                    self.stack[-1][2] = False
                output.extend(b'"')
                if self.string.credits_obscured:
                    # Claude's quota classifier needs this fact, even when the underlying word is private.
                    output.extend(b',"' + _CREDITS_HINT + b'":true')
                self.string = None
                data = data[end + 1:]
            elif self.line is not None:
                first, newline, data = data.partition(b'\n')
                masked, self.line = self.plain.consume(self.line + first, bool(newline) or final)
                output.extend(masked + newline)
                if newline:
                    self.line = None
            elif not self.stack:
                stripped = data.lstrip(b' \t\n\r')
                output.extend(data[:len(data) - len(stripped)])
                data = stripped
                if not data:
                    break
                start = data[:1]
                member = data[1:].lstrip(b' \t\n\r')[:1]
                if start in (b'{', b'[') and not member and not final and len(data) < _MAX_JSON_PREFIX:
                    self.root_prefix = data
                    break
                expected = b'"}' if start == b'{' else b'{["-0123456789tfn]'
                if start in (b'{', b'[') and member in expected:
                    self.start(start)
                    output.extend(data[:1])
                    data = data[1:]
                else:
                    self.line = b''
            else:
                punctuation = _JSON_PUNCTUATION.search(data)
                if punctuation is None:
                    output.extend(data)
                    break
                token = punctuation.group()
                output.extend(data[:punctuation.end()])
                data = data[punctuation.end():]
                frame = self.stack[-1]
                if token == b'"':
                    self.string = _JsonString(self.redactions, frame[1], frame[2], frame[3] and frame[2])
                elif token in (b'{', b'['):
                    self.start(token, frame[1] == b'modelUsage')
                elif token in (b'}', b']'):
                    self.stack.pop()
                elif token == b',' and frame[0] == b'{':
                    frame[1], frame[2] = None, True
        if final:
            if self.string is not None:
                masked, _, _ = self.string.take(b'', True)
                output.extend(masked)
            if self.line is not None:
                masked, _ = self.plain.consume(self.line, True)
                output.extend(masked)
        return output, b''

    def start(self, token, model_usage=False):
        self.stack.append([token, None, token == b'{', model_usage])


def _write_all(fd, data):
    pending = memoryview(data)
    while pending:
        pending = pending[os.write(fd, pending):]


class _Stream:
    def __init__(self, source, target, redactions):
        self.source = source
        self.target = target
        self.redactions = redactions
        self.pending = b''

    def forward(self, chunk):
        output, self.pending = self.redactions.consume(self.pending + chunk, final=not chunk)
        try:
            _write_all(self.target, output)
        except BrokenPipeError:
            return False
        return bool(chunk)


def _forward(child, streams):
    open_streams = {stream.source.fileno(): stream for stream in streams}
    while open_streams:
        exited = child.poll() is not None
        ready, _, _ = select.select(list(open_streams), [], [], 0 if exited else _EXIT_POLL_SECONDS)
        if exited and not ready:
            for stream in open_streams.values():
                stream.forward(b'')
                stream.source.close()
            return
        for fd in ready:
            stream = open_streams[fd]
            if not stream.forward(os.read(fd, _READ_SIZE)):
                stream.source.close()
                del open_streams[fd]


def run_redacted(command, env, secrets, *, json_stdout=False):
    """Run in the current process group and return the provider's shell-style status."""
    secrets = tuple(secrets)
    redactions = _Redactions(secrets)
    if redactions.matcher is None:
        status = subprocess.run(command, env=env, check=False).returncode
    else:
        stdout = _JsonOutput(_Redactions(secrets, json_variants=False), redactions) if json_stdout else redactions
        with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as child:
            _forward(child, (_Stream(child.stdout, 1, stdout), _Stream(child.stderr, 2, redactions)))
            status = child.wait()
    return status if status >= 0 else 128 - status
