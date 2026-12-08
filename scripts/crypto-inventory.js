'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const SOURCE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx', '.py', '.go',
  '.java', '.kt', '.kts', '.rs', '.c', '.h', '.cpp', '.hpp', '.cs', '.swift', '.rb', '.php',
]);
const EXCLUDED_DIR = /^(?:\.git|\.thumbgate|node_modules|vendor|dist|build|docs?|documentation|licen[cs]es?|third[_-]party)$/i;
const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx']);
const MAX_FILE_BYTES = 1024 * 1024;
const GATE_ID = 'crypto-inventory';
const SIGNATURE_REPLACEMENT = 'ML-DSA (FIPS 204) or SLH-DSA (FIPS 205)';
const KEY_EXCHANGE_REPLACEMENT = 'ML-KEM (FIPS 203) through a vetted protocol';

const CURVE = String.raw`(?:P-(?:256|384|521)|secp(?:192|224|256|384|521)[kr][12]|prime256v1|x25519|x448|brainpoolP(?:256|384|512)r1)`;
const LARGE_INTEGER = String.raw`(?:0x[\da-f_]{16,}|\d[\d_]{19,})n?\b`;
const NUMERIC_ASSIGNMENT = String.raw`\s*[:=]\s*(?:[\w.]+\(\s*)?['"]?${LARGE_INTEGER}`;

const RULES = [
  {
    primitive: 'RSA sign/verify',
    patterns: [
      /\b(?:createSign|createVerify|sign|verify|SignData|VerifyData|getInstance)\s*\(\s*['"](?:RSA[-_][\w-]+|SHA\d+withRSA|RSASSA-PSS)['"]/gi,
      /\b(?:rsa\.(?:Sign|Verify)(?:PKCS1v15|PSS)|RSA_(?:sign|verify))\s*\(/gi,
    ],
    why: 'Shor’s algorithm can factor the RSA modulus and enable signature forgery.',
    replacement: SIGNATURE_REPLACEMENT,
  },
  {
    primitive: 'RSA',
    patterns: [
      /\b(?:from|import)\s+(?:Crypto\.PublicKey\s+import\s+RSA|cryptography\.hazmat\.primitives\.asymmetric\s+import\s+rsa)\b/gi,
      /\b(?:from|import|use|require\s*\()\s*['"]?(?:crypto\/rsa|Crypto\.PublicKey\.RSA|cryptography\.hazmat\.primitives\.asymmetric\.rsa|java\.security\.interfaces\.RSA\w+|rsa::)/gi,
      /\b(?:generateKeyPair(?:Sync)?|getInstance)\s*\(\s*['"]rsa['"]|\b(?:algorithm|name|alg)\s*[:=]\s*['"](?:RSA-OAEP|RSA-PSS|RSASSA-PKCS1-v1_5|RS(?:256|384|512))['"]/gi,
      /\b(?:RSA_(?:new|generate_key_ex|public_encrypt|private_decrypt)|rsa\.(?:newkeys|generate_private_key))\s*\(/gi,
    ],
    why: 'Shor’s algorithm can factor the RSA modulus and recover the private key.',
    replacement: `${SIGNATURE_REPLACEMENT} for signing, or ${KEY_EXCHANGE_REPLACEMENT} for key establishment`,
  },
  {
    primitive: 'ECDSA',
    patterns: [
      /\b(?:from|import|use|require\s*\()\s*['"]?(?:crypto\/ecdsa\b|ecdsa(?=['"\s;]|::))/gi,
      /\b(?:algorithm|name|alg)\s*[:=]\s*['"]ECDSA['"]|\bgetInstance\s*\(\s*['"]SHA\d+withECDSA['"]/gi,
      /\b(?:ecdsa\.(?:Sign(?:ASN1)?|Verify(?:ASN1)?)|ec\.ECDSA|ECDSA_(?:sign|verify)|ECDsa\.Create)\s*\(/gi,
    ],
    why: 'Shor’s algorithm can recover the signing key from the elliptic-curve public key.',
    replacement: SIGNATURE_REPLACEMENT,
  },
  {
    primitive: 'ECDH',
    patterns: [
      /\b(?:from|import|use|require\s*\()\s*['"]?(?:crypto\/ecdh|x25519_dalek|cryptography\.hazmat\.primitives\.asymmetric\.x(?:25519|448))\b/gi,
      /\bfrom\s+cryptography\.hazmat\.primitives\.asymmetric\s+import\s+x(?:25519|448)\b/gi,
      /\b(?:algorithm|name|alg)\s*[:=]\s*['"](?:ECDH|X25519|X448)['"]|\b(?:getInstance|generateKeyPair(?:Sync)?)\s*\(\s*['"](?:ECDH|X25519|X448)['"]/gi,
      /\b(?:createECDH|ECDH_compute_key|ECDiffieHellman\.Create|ec\.ECDH|(?:X25519|X448)PrivateKey\.generate)\s*\(/gi,
    ],
    why: 'Shor’s algorithm can recover an elliptic-curve private key and break the key agreement.',
    replacement: KEY_EXCHANGE_REPLACEMENT,
  },
  {
    primitive: 'Hard-coded prime or modulus',
    patterns: [new RegExp(String.raw`\b(?:[a-z_]\w*[_-])?(?:prime\d*|modulus|p|q)\b${NUMERIC_ASSIGNMENT}`, 'gi')],
    why: 'A fixed RSA or finite-field DH parameter does not prevent Shor’s algorithm. Confirm its cryptographic use.',
    replacement: `${SIGNATURE_REPLACEMENT} for signatures or ${KEY_EXCHANGE_REPLACEMENT} for key agreement`,
  },
  {
    primitive: 'Classical curve literal',
    patterns: [
      new RegExp(String.raw`\b(?:namedCurve|curveName|curve|ecCurve)\s*[:=]\s*['"]${CURVE}['"]`, 'gi'),
      new RegExp(String.raw`\b(?:createECDH|ECGenParameterSpec|elliptic\.ec)\s*\(\s*['"]${CURVE}['"]`, 'gi'),
      new RegExp(String.raw`\b(?:curve[ab]|curveOrder|generator[xy])\b${NUMERIC_ASSIGNMENT}`, 'gi'),
    ],
    why: 'These curves rely on a discrete logarithm problem that Shor’s algorithm can solve.',
    replacement: `${SIGNATURE_REPLACEMENT} for signatures or ${KEY_EXCHANGE_REPLACEMENT} for key agreement`,
  },
  {
    primitive: 'TLS pinning list',
    patterns: [
      /\b(?:certificatePin(?:s|ning|List)|certPins|publicKeyPins|spkiPins|tlsPins|pinned(?:SPKI|PublicKeys|Certificates|Fingerprints))['"]?\s*[:=]\s*(?:\[\s*[^\]\s]|\{\s*[^}\s])/gi,
      /\bCertificatePinner\s*\.\s*Builder\s*\(\s*\)\s*\.\s*add\s*\(/gi,
    ],
    why: 'Pins can tie deployments to classical certificate keys and obstruct rotation. Inspect the pinned key and chain.',
    replacement: 'rotation to PQ-capable TLS certificates and pins where supported, with hybrid ML-KEM key establishment',
  },
  {
    primitive: 'Hand-written crypto candidate',
    patterns: [new RegExp([
      String.raw`\b(?:function|def|func|fn)\s+`,
      String.raw`(?:(?:custom|manual|handwritten|homemade)_?(?:encrypt|decrypt|sign|verify|cipher|crypto)|`,
      String.raw`xor_?(?:encrypt|decrypt|cipher)|(?:rsa|ecdsa|ecdh)_?(?:sign|verify|encrypt|decrypt|derive|keygen))`,
      String.raw`\s*\([^{};]{0,300}?\)\s*(?:(?:->|:)\s*[\w.[\]<>]+\s*)?[:{][^{}]{0,600}?(?:\^|%|<<|>>|\bpow\s*\()`,
    ].join(''), 'gi')],
    why: 'Local cryptographic arithmetic can hide side channels or depend on classical assumptions. Review the implementation.',
    replacement: 'a vetted library with ML-DSA for signatures or ML-KEM for key establishment, as appropriate',
  },
];

function sourceFile(file) {
  return SOURCE_EXTENSIONS.has(path.extname(file).toLowerCase())
    && !file.split('/').some((part) => EXCLUDED_DIR.test(part))
    && !/\.(?:min|lock)\.[^.]+$/i.test(file);
}

function blank(text) {
  return text.replace(/[^\r\n]/g, ' ');
}

function normalizeToken(token) {
  if (/^(['"`])[\w@.+:/=\-]+\1$/.test(token)) return token.replace(/^`|`$/g, '"');
  if (/^['"`]/.test(token) && !/^(?:"{3}|'{3})/.test(token)) {
    // Keep the delimiters for pin lists while masking literal contents.
    return '"' + blank(token.slice(1, -1)) + '"';
  }
  return blank(token);
}

function normalizeSource(source, extension) {
  const isJs = JS_EXTENSIONS.has(extension);
  const hashComments = ['.py', '.rb', '.php'].includes(extension);
  const tokens = [
    hashComments && /#[^\r\n]*/,
    (!hashComments || extension === '.php') && /\/\/[^\r\n]*/,
    (!hashComments || extension === '.php') && /\/\*[\s\S]*?\*\//,
    extension === '.py' && /"{3}[\s\S]*?"{3}|'{3}[\s\S]*?'{3}/,
    /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'/,
    // Regex literals first, so a backtick inside one is not read as a template start.
    isJs && /(?<=[(=:,!&|?{};[]\s*|\breturn\s+)\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/,
    isJs ? /[`{}]/ : /`(?:\\[\s\S]|[^`\\])*`/,
  ].filter(Boolean);
  const tokenPattern = new RegExp(tokens.map((token) => token.source).join('|'), 'g');
  if (!isJs) return source.replace(tokenPattern, normalizeToken);

  return normalizeJavaScript(source, tokenPattern);
}

function normalizeJavaScript(source, tokenPattern) {
  // Keep code inside interpolations and mask prose in the template itself.
  const templateChunk = /(?:\\(?:[\s\S]|$)|[^`\\$]|\$(?!\{))*(?:`|\$\{|$)/y;
  const interpolations = [];
  const chunks = [];
  let offset = 0;
  let inTemplate = false;
  while (offset < source.length) {
    tokenPattern.lastIndex = offset;
    const match = inTemplate ? null : tokenPattern.exec(source);
    if (!match && !inTemplate) break;
    const token = match?.[0] || '';
    if (match) {
      chunks.push(source.slice(offset, match.index));
      offset = tokenPattern.lastIndex;
    }

    const depth = interpolations.length - 1;
    if (inTemplate || token === '`') {
      templateChunk.lastIndex = offset;
      const [chunk] = templateChunk.exec(source);
      const interpolated = chunk.endsWith('${');
      if (interpolated) interpolations.push(0);
      chunks.push(inTemplate || interpolated ? blank(token + chunk) : normalizeToken(token + chunk));
      offset = templateChunk.lastIndex;
      inTemplate = false;
    } else if (depth >= 0 && token === '}' && interpolations[depth] === 0) {
      interpolations.pop();
      chunks.push(' ');
      inTemplate = true;
    } else if (token === '{' || token === '}') {
      if (depth >= 0) interpolations[depth] += token === '{' ? 1 : -1;
      chunks.push(token);
    } else {
      chunks.push(normalizeToken(token));
    }
  }
  return chunks.join('') + source.slice(offset);
}

function scanSource(file, source) {
  let code = normalizeSource(source, path.extname(file).toLowerCase());
  if (file.endsWith('.go')) {
    // Give each line of a grouped import the same context as a standalone import.
    code = code.replace(/\bimport\s*\(([^)]*)\)/g, (_, imports) => imports.replace(/^([ \t]*)(?:\w+\s+)?(?=["])/gm, '$1import '));
  }
  const findings = [];
  for (const { patterns, ...rule } of RULES) {
    const lines = new Set();
    for (const pattern of patterns) {
      let line = 1;
      let offset = 0;
      for (const match of code.matchAll(pattern)) {
        line += (code.slice(offset, match.index).match(/\n/g) || []).length;
        offset = match.index;
        lines.add(line);
      }
    }
    for (const line of lines) findings.push({ file, line, ...rule });
  }
  return findings.sort((a, b) => a.line - b.line || a.primitive.localeCompare(b.primitive));
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function relativeToRepo(root, file, cwd = root) {
  const relative = path.relative(root, path.resolve(cwd, file));
  return relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    ? relative.split(path.sep).join('/') : null;
}

function scanFile(root, file) {
  const absolute = path.join(root, file);
  let fd;
  try {
    // Reject symlinks (including parent directories), special files and stale index entries.
    if (fs.realpathSync(absolute) !== absolute || !fs.lstatSync(absolute).isFile()) return [];
    fd = fs.openSync(absolute, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return [];
    const buffer = Buffer.allocUnsafe(stat.size);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const content = buffer.subarray(0, bytes);
    if (content.includes(0)) return [];
    return scanSource(file, content.toString('utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR' && err.code !== 'ELOOP') {
      console.error(`Skipped ${JSON.stringify(file)} (${err.code || 'read error'})`);
    }
    return [];
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function sessionFiles(root, sessionId, log, projectKey) {
  const files = new Set();
  for (const event of log) {
    if (event.sessionId !== sessionId || event.projectKey !== projectKey || event.gateId === GATE_ID
        || !['allow', 'warn', 'log'].includes(event.decision)) continue;
    const input = event.toolInput || {};
    const file = input.file_path || input.filePath || input.notebook_path || input.path;
    if (typeof file !== 'string' || /^\w+:\/\//.test(file)) continue;
    const cwd = typeof input.cwd === 'string' ? path.resolve(root, input.cwd) : root;
    const relative = relativeToRepo(root, file, cwd);
    if (relative) files.add(relative);
  }
  return files;
}

function main(argv) {
  try {
    const { values } = parseArgs({ args: argv, options: {
      enable: { type: 'boolean' },
      root: { type: 'string' },
      session: { type: 'string' },
    } });
    if (!values.enable) {
      console.error('Crypto inventory is disabled. Pass --enable to run it.');
      return 0;
    }

    const root = fs.realpathSync(git(values.root || process.cwd(), ['rev-parse', '--show-toplevel']).replace(/\r?\n$/, ''));
    const { getAuditLogPath, readAuditLog, recordAuditEvent } = require('./audit-trail');
    const files = new Set(git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean));
    const touched = values.session
      ? sessionFiles(root, values.session, readAuditLog(getAuditLogPath({ cwd: root })), require('./project-identity').resolveLocalProject(root).projectKey)
      : null;

    for (const file of [...files].sort()) {
      if (!sourceFile(file) || (touched && !touched.has(file))) continue;
      for (const finding of scanFile(root, file)) {
        const { line, primitive, why, replacement } = finding;
        const message = `${why} Consider ${replacement}.`;
        recordAuditEvent({
          cwd: root, sessionId: values.session, toolName: GATE_ID, toolInput: { file, line, primitive },
          decision: 'log', gateId: GATE_ID, source: GATE_ID, message,
        });
        console.log(`${JSON.stringify(file)}:${line} | ${primitive} | ${message}`);
      }
    }
    return 0;
  } catch (err) {
    console.error(`Crypto inventory could not finish: ${err.message}`);
    return 1;
  }
}

module.exports = { main, scanSource };
