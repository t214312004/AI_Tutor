"""Executable discovery and shared errors for subscription adapters."""
import json
import os
from pathlib import Path
import shutil


class ProviderError(RuntimeError):
    pass


_SHELL_WRAPPERS = ('.cmd', '.ps1', '.bat')


def _global_codex_scripts():
    seen = set()
    candidates = []

    def add_root(root):
        if not root:
            return
        base = Path(root)
        for rel in (
            Path('node_modules/@openai/codex/bin/codex.js'),
            Path('lib/node_modules/@openai/codex/bin/codex.js'),
        ):
            script = base / rel
            key = os.path.normcase(str(script))
            if key not in seen:
                seen.add(key)
                candidates.append(script)

    for name in ('codex.cmd', 'codex.ps1', 'codex'):
        found = shutil.which(name)
        if found:
            parent = Path(found).parent
            add_root(parent)
            if parent.name.lower() == 'bin':
                add_root(parent.parent)
    add_root(os.environ.get('npm_config_prefix'))
    if os.name == 'nt':
        appdata = os.environ.get('APPDATA')
        if appdata:
            add_root(Path(appdata) / 'npm')
    return candidates


def codex_command():
    override = os.environ.get('TUTOR_CODEX_EXECUTABLE')
    if override:
        executable = shutil.which(override)
        if not executable or executable.lower().endswith(_SHELL_WRAPPERS):
            raise ProviderError('TUTOR_CODEX_EXECUTABLE 必須指向可直接執行的 Codex CLI。')
        return [str(Path(executable).resolve())]
    exe = shutil.which('codex')
    if exe and not exe.lower().endswith(_SHELL_WRAPPERS):
        return [str(Path(exe).resolve())]
    node = shutil.which('node')
    if node:
        for script in _global_codex_scripts():
            if script.is_file():
                return [node, str(script.resolve())]
    native = shutil.which('codex.exe') if os.name == 'nt' else None
    if native and not native.lower().endswith(_SHELL_WRAPPERS):
        return [str(Path(native).resolve())]
    raise ProviderError('找不到全域安裝的 Codex CLI；請先執行 npm install -g @openai/codex，或設定 TUTOR_CODEX_EXECUTABLE')


if __name__ == '__main__':
    print(json.dumps(codex_command()))
