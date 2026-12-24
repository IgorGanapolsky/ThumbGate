// Runs Capture Negative Feedback once per text and compares what was saved with what was typed.
const cp = require('child_process'), fs = require('fs'), path = require('path');
const [ext, tmp] = process.argv.slice(2);
const texts = ['agent ran the wrong migration on the users table', 'he said "done" and it was not', 'rm -rf build & git push | tee log > out.txt', '100% sure %PATH% ^caret^ (x)', "it's C:\\Users\\me\\ again!"];
texts.forEach((text, i) => {
  const ws = path.join(tmp, `t${i}`);
  const out = cp.spawnSync(process.execPath, [path.join(__dirname, 'run.js'), ext, ws, text, 'capture-only'], { encoding: 'utf8' }).stdout;
  const log = path.join(ws, '.thumbgate', 'feedback-log.jsonl');
  const saved = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l).submittedContext) : ['(no log)'];
  console.log(`${saved.length === 1 && saved[0] === text ? 'SAME' : 'DIFFERENT'}\n  typed: ${text}\n  saved: ${saved.join(' || ')}\n  shown: ${out.split('\n').slice(2).join(' ').trim().slice(0, 300)}`);
});
