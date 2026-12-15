"""Export one provider into an already-private, new diagnostic profile; never copy account or Hook state."""
import json
from pathlib import Path
import sys
import tomllib


def literal(value):
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, bool):
        return str(value).lower()
    if isinstance(value, (int, float)):
        return json.dumps(value, allow_nan=False)
    if isinstance(value, list):
        return '[' + ', '.join(literal(item) for item in value) + ']'
    if isinstance(value, dict):
        return '{ ' + ', '.join(literal(key) + ' = ' + literal(item) for key, item in value.items()) + ' }'
    raise ValueError('provider_value_type_not_supported')


source, home, node, fixture = map(Path, sys.argv[1:])
target = home / 'config.toml'
if target.exists():
    sys.exit('profile_config_exists')
with source.open('rb') as stream:
    config = tomllib.load(stream)
selected = config.get('model_provider')
provider = config.get('model_providers', {}).get(selected)
if not isinstance(provider, dict) or not isinstance(config.get('model'), str):
    sys.exit('selected_provider_unavailable')
if provider.get('requires_openai_auth') is True:
    sys.exit('oauth_profile_not_exported')
profile = {key: config[key] for key in ('model_provider', 'model', 'model_reasoning_effort') if key in config}
profile.update(approval_policy='never', sandbox_mode='read-only', model_providers={selected: provider})
lines = [key + ' = ' + literal(value) for key, value in profile.items()]
lines += ['', '[mcp_servers.compact_native_recovery_probe]', 'command = ' + literal(str(node)), 'args = ' + literal([str(fixture)]), 'env_vars = ' + literal(['CODEX_HOME', 'COMPACT_TRIGGER_DATA', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATH', 'TEMP', 'TMP', 'CODEX_APP_TOOLS_PIPE_PATH', 'CODEX_APP_TOOLS_CALLER_HOST_ID']), 'startup_timeout_sec = 15']
with target.open('x', encoding='utf-8', newline='\n') as stream:
    stream.write('\n'.join(lines) + '\n')
print(json.dumps({'provider': selected, 'model': config['model'], 'accountStateCopied': False}))
