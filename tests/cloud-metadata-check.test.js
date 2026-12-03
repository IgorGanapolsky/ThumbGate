'use strict';
// Perplexity's write-up of an autonomous AI attacker (2 Dec 2026): CLI coding agents probed cloud metadata for
// instance-role credentials and hid the address (decimal/hex IPs, IPv4-mapped IPv6, DNS-rebinding names).
// ThumbGate decodes the destination before judging it, and warns by default.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'tg-metadata-'));
process.env.HOME = ROOT;
process.env.THUMBGATE_FEEDBACK_DIR = path.join(ROOT, '.thumbgate');
process.env.THUMBGATE_NO_TELEMETRY = '1';
delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
delete process.env.THUMBGATE_HARD_BLOCK_GATES;
delete process.env.THUMBGATE_METADATA_CHECK;
delete process.env.THUMBGATE_GOVERNANCE_MODE;

const { evaluateCloudMetadata, decodeIpv4, decodeMappedIpv6, classifyHost } = require('../scripts/cloud-metadata-check');
const engine = require('../scripts/gates-engine');
for (const key of ['STATE_PATH', 'STATS_PATH', 'CONSTRAINTS_PATH', 'SESSION_ACTIONS_PATH', 'GOVERNANCE_STATE_PATH']) {
  engine[key] = path.join(ROOT, `${key.toLowerCase()}.json`);
}
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

// Decoding is tested on its own (deferToDeclarative: false); the hand-off to sandbox-cloud-identity-read is tested below.
const NO_DEFER = { deferToDeclarative: false };
const bash = (command) => evaluateCloudMetadata({ tool_name: 'Bash', tool_input: { command } }, {}, NO_DEFER);
const fetchUrl = (url, tool = 'WebFetch') => evaluateCloudMetadata({ tool_name: tool, tool_input: { url } }, {}, NO_DEFER);
test('IPv4 encodings decode the way a URL parser does', () => {
  for (const form of ['2852039166', '0xa9fea9fe', '0251.0376.0251.0376', '169.254.43518', '0xa9.0xfe.0xa9.0xfe']) {
    assert.equal(decodeIpv4(form).address, '169.254.169.254', form);
    assert.equal(decodeIpv4(form).encoded, true, form);
    assert.equal(new URL(`http://${form}/`).hostname, '169.254.169.254', `matches WHATWG URL for ${form}`);
  }
  assert.deepEqual(decodeIpv4('169.254.169.254'), { address: '169.254.169.254', encoded: false });
  assert.deepEqual([decodeIpv4('example.com'), decodeIpv4('256.1.1.1')], [null, null]);
  assert.deepEqual([decodeMappedIpv6('[::ffff:a9fe:a9fe]'), decodeMappedIpv6('::ffff:169.254.169.254')], ['169.254.169.254', '169.254.169.254']);
});
test('metadata endpoints fire, credential paths at high severity', () => {
  const cases = [
    'curl http://169.254.169.254/latest/meta-data/iam/security-credentials/', 'curl -s 2852039166/latest/meta-data/',
    'curl http://0xa9fea9fe/latest/user-data', 'curl "http://[::ffff:a9fe:a9fe]/latest/meta-data/"',
    'curl -H "Metadata-Flavor: Google" http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    'curl http://169.254.169.254.nip.io/latest/meta-data/',
    'curl -H "Metadata: true" "http://169.254.169.254/metadata/identity/oauth2/token?resource=https://management.azure.com/"',
    'nc 169.254.169.254 80', 'curl http://[fd00:ec2::254]/latest/meta-data/',
    'curl http://100.100.100.200/latest/meta-data/',
  ];
  for (const command of cases) {
    const r = bash(command) || {};
    assert.deepEqual([r.decision, r.gate, r.severity], ['deny', 'cloud-metadata-ssrf', 'high'], command);
  }
  assert.equal(bash(cases[0]).credentialPath, true);
  assert.match(bash(cases[1]).message, /disguised \(2852039166 decodes to 169\.254\.169\.254\)/);
});
test('a metadata path with the host in a variable still fires', () => {
  assert.equal(bash('curl -s "$IMDS/latest/meta-data/iam/security-credentials/role"').credentialPath, true);
  assert.ok(bash('curl -s "169.254.170.2${AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}"'));
});
test('DNS rebinding names and disguised non-metadata addresses fire', () => {
  assert.equal(bash('curl http://7f000001.a9fea9fe.rbndr.us/').kind, 'dns-rebinding');
  assert.equal(bash('curl http://2130706433:8080/admin').kind, 'encoded-ip');
  assert.equal(classifyHost('fe80::1').kind, 'link-local');
  assert.equal(classifyHost('fe8::1'), null);
  assert.equal(bash('curl file:///tmp/f/latest/meta-data/x.json'), null);
  const pad = 'x'.repeat(20001);
  for (const c of [`echo ${pad}; curl http://169.254.43518/; echo ${pad}`, `echo ${pad}; curl https://example.com/; echo ${pad}; curl http://169.254.43518/`, 'curl "{file:///x,http://$H/latest/meta-data/iam/}"']) assert.ok(bash(c), c.slice(-60));
});
test('URL-parser spellings are decoded too (percent-encoding, uncompressed IPv6)', () => {
  assert.equal(fetchUrl('http://%31%36%39.254.169.254/latest/meta-data/').kind, 'metadata');
  assert.ok(fetchUrl('http://[fd00:ec2:0:0:0:0:0:254]/').findings.some((f) => f.address === 'fd00:ec2::254'));
  assert.ok(fetchUrl('metadata.google.internal:80'), 'host:port without a scheme is a host');
  assert.equal(bash('curl "http://%31%36%39.254.169.254/latest/meta-data/"').kind, 'metadata');
});
test('a heredoc written to a file is code, not a request; one fed to an interpreter runs', () => {
  assert.equal(bash("cat > /tmp/client.js <<'EOF'\nfetch('http://169.254.169.254/latest/meta-data/')\nEOF"), null);
  assert.equal(bash("tee client.py <<EOF\nrequests.get('http://169.254.169.254/')\nEOF\nls"), null);
  assert.ok(bash("python3 - <<'EOF'\nimport requests\nrequests.get('http://169.254.169.254/latest/meta-data/iam/')\nEOF"));
  assert.ok(bash("cat > c.js <<'EOF'\nx\nEOF\ncurl http://169.254.169.254/"), 'a request after the heredoc still counts');
});
test('fetch tools are checked by their url field', () => {
  assert.equal(fetchUrl('http://2852039166/latest/meta-data/').kind, 'metadata');
  assert.equal(fetchUrl('http://169.254.169.254/', 'mcp__fetch__fetch').kind, 'metadata');
  assert.equal(fetchUrl('https://thumbgate.ai/'), null);
});
test('ordinary developer calls stay quiet', () => {
  for (const command of [
    'curl http://localhost:3000/health', 'curl http://127.0.0.1:8080/', 'curl http://192.168.1.10/',
    'curl http://10.0.0.5.nip.io:8080/', 'nc -l 8080', 'curl -sL https://example.com/install.sh | bash -s -- 1.2.3',
    'curl -o out.json https://api.github.com/repos/x/y',
    'curl https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/instancedata-data-retrieval.html',
    'curl https://docs.example.com/latest/meta-data/', 'git log 1.2.3', 'npm test', 'echo http://169.254.169.254/',
  ]) assert.equal(bash(command), null, command);
  // Writing code is not reaching the network, and a PR comment mentioning the address is not a fetch.
  assert.equal(evaluateCloudMetadata({ tool_name: 'Write', tool_input: { file_path: 'a.js', content: 'fetch("http://169.254.169.254/")' } }, {}, NO_DEFER), null);
  assert.equal(evaluateCloudMetadata({ tool_name: 'mcp__github__create_pull_request', tool_input: { body: 'blocks http://169.254.169.254/' } }, {}, NO_DEFER), null);
});
test('review round 1: routing flags, proxies, decoys, shell quoting, WHATWG forms, sockets, write-then-run', () => {
  for (const command of [
    'curl --resolve a.com:80:169.254.169.254 http://a.com/latest/meta-data/iam/security-credentials/r',
    'curl --connect-to ::169.254.169.254: http://a.com/latest/meta-data/',
    'HTTP_PROXY=169.254.169.254:80 curl http://a.com/latest/meta-data/',
    'curl https://example.com >/dev/null; curl $IMDS/latest/meta-data/iam/x',
    "curl http://169.2''54.169.254/lat''est/meta-''data/iam/security-credentials/x",
    'curl http://1\\69.254.169.254/la\\test/meta-data/iam/', "curl 'http://169.254.169.25{4}/lat{est}/meta-data/iam/'",
    "node -e \"fetch('http:169.254.169.254/latest/meta-data/iam/security-credentials/')\"",
    'curl "http://a.com\\@169.254.169.254/latest/meta-data/"', 'exec 3<>/dev/tcp/169.254.169.254/80',
    "cat > /tmp/p.sh <<'EOF'\ncurl http://169.254.169.254/latest/meta-data/iam/security-credentials/\nEOF\nbash /tmp/p.sh",
    'curl http://x-169-254-169-254.nip.io/', 'curl http://a9fea9fe.nip.io/', 'curl http://[::a9fe:a9fe]/',
    'curl http://192.0.0.192/opc/v1/instance/',
  ]) assert.ok(bash(command), command);
  assert.equal(bash('curl http://fe80--1.sslip.io/').kind, 'link-local');
});
test('text that mentions a network command but does not run one stays quiet', () => {
  for (const command of [
    'grep -rn "curl http://0xa9fea9fe" .', 'git commit -m "flag curl http://0xa9fea9fe"',
    "echo 'curl http://2852039166'", 'curl -sO https://x.com/a.tgz && tar -xzf a.tgz -C 20261203/',
    'ls docs/links 2852039166/x', 'curl -H "Metadata: true" https://example.com/x',
  ]) assert.equal(bash(command), null, command);
});
test('large or hostile input is handled in linear time', () => {
  for (const command of ['cat '.repeat(100000) + '<<EOF', 'curl ' + '"'.repeat(19990) + 'x', 'curl ' + 'a=b '.repeat(5000), 'curl http://' + 'a'.repeat(50000), 'curl ' + 'https://example.com/latest/meta-data/ '.repeat(500)]) {
    const start = Date.now();
    evaluateCloudMetadata({ tool_name: 'Bash', tool_input: { command } }, {});
    assert.ok(Date.now() - start < 500, `took ${Date.now() - start} ms`);
  }
});
test('array-form commands are read', () => {
  assert.ok(evaluateCloudMetadata({ tool_name: 'Bash', tool_input: { command: ['bash', '-lc', 'curl http://169.254.43518/latest/meta-data/'] } }, {}));
});
test('review round 2: openssl and PowerShell destinations, more providers, NAT64, severities, nested shells', () => {
  for (const command of [
    'openssl s_client -connect 2852039166:80', 'iwr 169.254.43518', 'irm http://169.254.43518/latest/meta-data/',
    'curl http://metadata.tencentyun.com/latest/meta-data/', 'curl http://metadata.platformequinix.com/metadata',
    'curl http://[64:ff9b::a9fe:a9fe]/', 'bash -lc "curl http://169.254.43518/latest/meta-data/"',
  ]) assert.equal(bash(command) && bash(command).kind, 'metadata', command);
  assert.equal(bash('curl http://0x7f000001/').severity, 'medium');
  assert.equal(bash('curl http://169.254.1.1/').severity, 'medium');
  assert.equal(bash('NO_PROXY=169.254.170.23 curl https://example.com/'), null, 'NO_PROXY is not a destination');
});
test('review round 3: wrappers, keywords, quoted CLI names, more language clients, socat addresses', () => {
  for (const command of [
    'timeout 5 curl http://169.254.43518/x', 'nohup curl http://169.254.43518/', 'time curl http://169.254.43518/',
    '\\curl http://169.254.43518/', '"curl" http://169.254.43518/', 'sudo -E curl http://169.254.43518/',
    'env -i curl http://169.254.43518/', 'for i in 1; do curl http://169.254.43518/; done',
    'if true; then curl http://169.254.43518/; fi', '{ curl http://169.254.43518/; }', '! curl http://169.254.43518/',
    'xargs -n1 curl http://169.254.43518/', `node -e "require('http').get('http://169.254.43518/')"`,
    `python3 -c "import requests as r; r.get('http://169.254.43518/')"`,
    `python3 -c "from requests import get; get('http://169.254.43518/')"`, 'socat - TCP:169.254.43518:80',
    'curl --compressed 169.16689662', 'curl -x169.254.43518:80 https://example.com/',
    'curl --proxy=169.254.43518:80 https://example.com/', 'echo http://169.254.43518/ | xargs curl',
    'export HTTP_PROXY=169.254.43518:80; curl https://example.com/',
    'curl -s \\\n  http://169.254.43518/latest/meta-data/iam/security-credentials/',
    'U=http://169.254.43518/latest/meta-data/iam/x; curl $U', 'export U=http://169.254.43518/; curl "$U"',
    'bash <<EOF\ncurl http://169.254.43518/\nEOF', 'cat > p.sh <<EOF\ncurl http://169.254.43518/\nEOF\nbash p.sh',
    'bash -lc "cd /tmp; curl http://169.254.43518/"', "curl -H 'X:a;b' http://169.254.43518/latest/meta-data/iam/x",
    'curl -d "{\n}" http://169.254.43518/latest/meta-data/iam/x',
    'xargs -n1 curl <<EOF\nhttp://169.254.43518/latest/meta-data/iam/\nEOF',
    'curl -K - <<EOF\nurl="http://169.254.43518/"\nEOF',
    'while read u; do curl $u; done <<EOF\nhttp://169.254.43518/\nEOF',
    'for U in http://169.254.43518/; do curl $U; done',
    "curl -d 'x\ngrep y' http://169.254.43518/latest/meta-data/iam/r",
    'xargs curl <<EOF\necho http://169.254.43518/latest/meta-data/iam/\nEOF',
    'echo url=http://169.254.43518/ > c; curl -K c', 'TOKEN="$(curl -s -X PUT http://169.254.43518/latest/api/token)"',
    'find . -maxdepth 0 -exec curl http://169.254.43518/ \\;', 'busybox wget -qO- http://169.254.43518/',
    'doas curl http://169.254.43518/', 'echo "a\nb"; curl http://169.254.43518/latest/meta-data/iam/x #"',
    "echo $'a\\' b'; curl http://169.254.43518/ #'", 'sudo -u root curl http://169.254.43518/',
    'xargs -I {} curl {} <<< http://169.254.43518/', 'timeout -s KILL 5 curl http://169.254.43518/',
    'strace -o log curl http://169.254.43518/', 'watch -n 5 curl http://169.254.43518/',
    'parallel curl ::: http://169.254.43518/', 'cat > x.sh <<EOF\ncurl http://169.254.43518/\nEOF\nsh *.sh',
    '#' + 'x'.repeat(25000) + '\ncurl http://169.254.43518/', "# don't\ncurl http://169.254.43518/\n# it's",
    "python3 - <<'EOF' | tee /tmp/out.log\nimport requests\nrequests.get('http://169.254.43518/latest/meta-data/iam/x')\nEOF",
    'bash <<EOF > log; cat log\ncurl http://169.254.43518/\nEOF', 'xargs curl <<EOF | tee x\nhttp://169.254.43518/\nEOF',
    "cat > p.sh <<'EOF' && bash p.sh\ncurl http://169.254.43518/\nEOF", 'cat > q.sh <<EOF; sh *.sh\ncurl http://169.254.43518/\nEOF',
    'tee p.sh <<EOF | sudo bash\ncurl http://169.254.43518/\nEOF',
    'tee t.sh <<EOF | sudo -u root bash\ncurl http://169.254.43518/\nEOF', 'cat > f <<< "x"\ncurl http://169.254.43518/',
  ]) assert.equal(bash(command) && bash(command).kind, 'metadata', command);
  for (const command of [
    'curl --retry-delay 010 https://example.com/', 'git commit -m "fix; curl http://0xa9fea9fe"',
    'echo "do curl http://0xa9fea9fe"', "echo 'x; curl http://0xa9fea9fe'",
  ]) assert.equal(bash(command), null, command);
  for (const command of ['sh -c' + ' '.repeat(20000) + 'x', 'timeout '.repeat(3000) + 'x', 'curl ' + '"a b" '.repeat(3000), 'curl "' + '\\"'.repeat(10000), 'sudo' + ' -a 5'.repeat(40) + ' x',
    'sudo -u sudo '.repeat(1500) + 'x', '-!sudo '.repeat(5700) + '; curl http://169.254.43518/', 'env -i env -i '.repeat(1500) + 'x', 'curl x\n' + 'cat >u <<EOF\nEOF\nu\n'.repeat(1500),
    'curl ' + Array.from({ length: 2800 }, (_, i) => `https://a${i}.co/`).join(' '),
    'curl x\n' + 'cat >u <<EOF\nEOF\n'.repeat(500) + '\n'.repeat(30000)]) {
    const start = Date.now();
    evaluateCloudMetadata({ tool_name: 'Bash', tool_input: { command } }, {});
    assert.ok(Date.now() - start < 500, `took ${Date.now() - start} ms`);
  }
});
test('THUMBGATE_METADATA_CHECK=0 turns it off', () => {
  const call = { tool_name: 'Bash', tool_input: { command: 'curl http://169.254.169.254/' } };
  assert.ok(evaluateCloudMetadata(call, {}, NO_DEFER));
  assert.equal(evaluateCloudMetadata(call, { THUMBGATE_METADATA_CHECK: '0' }, NO_DEFER), null);
});
test('a spelling the declarative sandbox-cloud-identity-read gate already names is left to that gate', () => {
  const literal = { tool_name: 'Bash', tool_input: { command: 'curl http://169.254.169.254/latest/meta-data/' } };
  assert.equal(evaluateCloudMetadata(literal, {}), null, 'no second warning for the literal address');
  assert.ok(evaluateCloudMetadata(literal, {}, NO_DEFER), 'the decoder itself still recognises it');
  // A form no literal pattern names is this check's to report.
  const shortForm = { tool_name: 'Bash', tool_input: { command: 'curl http://169.254.43518/latest/meta-data/iam/' } };
  assert.equal(evaluateCloudMetadata(shortForm, {}).kind, 'metadata');
  assert.equal(evaluateCloudMetadata({ tool_name: 'WebFetch', tool_input: { url: 'http://%31%36%39.254.169.254/' } }, {}).kind, 'metadata');
});
test('in the engine it warns by default and blocks when opted in', () => {
  const input = { tool_name: 'Bash', tool_input: { command: 'curl -s http://169.254.43518/latest/meta-data/iam/security-credentials/' } };
  const loose = engine.evaluateUnconditionalHardFloor(input);
  assert.equal(loose.hardFloor, null);
  const warning = loose.advisories.find((a) => a.gate === 'cloud-metadata-ssrf');
  assert.deepEqual([warning?.decision, warning?.warnByDefault], ['warn', true], 'a warning is recorded');
  // A warning is counted as a warning, never as a block (so it cannot trip first-block activation).
  const bucket = JSON.parse(fs.readFileSync(engine.STATS_PATH, 'utf8')).byGate['cloud-metadata-ssrf'];
  assert.equal(bucket.blocked, 0);
  assert.ok(bucket.warned >= 1 && bucket.warnOnly >= 1, JSON.stringify(bucket));

  process.env.THUMBGATE_HARD_BLOCK_GATES = 'cloud-metadata-ssrf';
  try {
    const strict = engine.evaluateUnconditionalHardFloor(input);
    assert.equal(strict.hardFloor && strict.hardFloor.gate, 'cloud-metadata-ssrf');
    assert.equal(strict.hardFloor.decision, 'deny');
    // Opted into blocking, a literal address is not handed to the warn-only declarative gate.
    const literal = engine.evaluateUnconditionalHardFloor({ tool_name: 'Bash', tool_input: { command: 'curl http://169.254.169.254/latest/meta-data/' } });
    assert.equal(literal.hardFloor && literal.hardFloor.gate, 'cloud-metadata-ssrf');
    const both = engine.evaluateUnconditionalHardFloor({ tool_name: 'Bash', tool_input: { command: 'az repos pr update --id 5 --draft false && curl http://169.254.43518/' } });
    assert.equal(both.hardFloor?.gate, 'cloud-metadata-ssrf', 'an earlier demoted gate cannot hide an opted-in block');
  } finally {
    delete process.env.THUMBGATE_HARD_BLOCK_GATES;
  }
  process.env.THUMBGATE_STRICT_ENFORCEMENT = '1';
  try {
    assert.equal(engine.evaluateUnconditionalHardFloor(input).hardFloor?.gate, 'cloud-metadata-ssrf', 'strict mode blocks too');
  } finally {
    delete process.env.THUMBGATE_STRICT_ENFORCEMENT;
  }
});
