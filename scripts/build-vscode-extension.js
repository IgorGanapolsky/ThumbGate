'use strict';

// Build the same direct-install VSIX on macOS and Linux. No marketplace
// access or publishing credentials are needed to package or test the archive.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { build: buildRuntime } = require('./build-claude-plugin-dist');

const extension = path.resolve(__dirname, '../plugins/vscode-extension');
const pkg = require(path.join(extension, 'package.json'));

function xml(value) {
  return String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function manifest() {
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xml(pkg.name)}" Version="${xml(pkg.version)}" Publisher="${xml(pkg.publisher)}"/>
    <DisplayName>${xml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${xml(pkg.description)}</Description>
    <Tags>${xml(pkg.keywords.join(','))}</Tags>
    <Categories>${xml(pkg.categories.join(','))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xml(pkg.engines.vscode)}"/>
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace"/>
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${xml(pkg.repository.url)}"/>
    </Properties>
    <License>extension/LICENSE</License>
    <Icon>extension/${xml(pkg.icon)}</Icon>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code"/></Installation>
  <Dependencies/>
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true"/>
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/${xml(pkg.icon)}" Addressable="true"/>
  </Assets>
</PackageManifest>\n`;
}

function contentTypes(dir) {
  const mime = {
    vsixmanifest: 'text/xml', js: 'application/javascript', json: 'application/json',
    png: 'image/png', svg: 'image/svg+xml', md: 'text/markdown', html: 'text/html', css: 'text/css',
  };
  const types = new Set();
  const rows = [];
  for (const file of fs.readdirSync(dir, { recursive: true }).sort()) {
    const st = fs.lstatSync(path.join(dir, file));
    if (st.isDirectory()) continue;
    if (!st.isFile()) throw new Error('Refusing non-file entry ' + file);
    const ext = path.extname(file).slice(1).toLowerCase();
    if (!ext) {
      rows.push(`  <Override PartName="/${xml(file)}" ContentType="application/octet-stream"/>`);
    } else if (!types.has(ext)) {
      rows.push(`  <Default Extension="${xml(ext)}" ContentType="${mime[ext] || 'application/octet-stream'}"/>`);
      types.add(ext);
    }
  }
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${rows.join('\n')}
</Types>\n`;
}

function packageVsix(outDir = extension, stageRuntime = buildRuntime) {
  const target = path.resolve(outDir, `${pkg.name}-${pkg.version}.vsix`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(target), '.thumbgate-vsix-'));
  try {
    const tree = path.join(tmp, 'tree');
    const dest = path.join(tree, 'extension');
    const runtime = path.join(dest, 'runtime');
    for (const file of ['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE', 'assets', 'src/extension.js']) {
      fs.cpSync(path.join(extension, file), path.join(dest, file), { recursive: true });
    }
    stageRuntime(runtime);
    const packaged = JSON.parse(fs.readFileSync(path.join(runtime, 'package.json'), 'utf8'));
    if (packaged.version !== pkg.version || Object.keys(packaged.dependencies || {}).length) {
      throw new Error('Expected the matching dependency-free ThumbGate runtime ' + pkg.version);
    }
    fs.accessSync(path.join(runtime, 'bin', 'cli.js'), fs.constants.R_OK);
    fs.writeFileSync(path.join(tree, 'extension.vsixmanifest'), manifest());
    fs.writeFileSync(path.join(tree, '[Content_Types].xml'), contentTypes(tree));
    const archive = path.join(tmp, 'extension.zip');
    cp.execFileSync('/usr/bin/zip', ['-X', '-q', '-r', archive, '.'], { cwd: tree, env: { PATH: '/usr/bin:/bin' } });
    fs.renameSync(archive, target);
    return target;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

module.exports = { packageVsix };
if (require.main === module) console.log(packageVsix(process.argv[2]));
