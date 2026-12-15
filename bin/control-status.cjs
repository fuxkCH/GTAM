const {controlStatus} = require('../lib/control-status.cjs');
const version = require('../.codex-plugin/plugin.json').version;
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', async () => {
  try { console.log(JSON.stringify(await controlStatus({...JSON.parse(input), version}))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
});
