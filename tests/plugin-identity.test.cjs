const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {pluginRoot,packagingRoot,marketplaceFile}=require('./fixtures/distribution-layout.cjs');

test('the distributable manifest exposes GTAM as its technical identity',()=>{
 const manifest=JSON.parse(fs.readFileSync(path.join(pluginRoot,'.codex-plugin/plugin.json'),'utf8'));
 assert.equal(manifest.name,'GTAM');
 assert.match(manifest.version,/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u);
 assert.equal(manifest.mcpServers,'./.mcp.json');
 const mcp=JSON.parse(fs.readFileSync(path.join(pluginRoot,'.mcp.json'),'utf8'));
 assert.ok(mcp.mcpServers.GTAM);
 assert.equal(manifest.interface.displayName,'GTAM');
 assert.match(manifest.description,/异常接管/u);
 assert.match(manifest.interface.shortDescription,/智商测试/u);
 assert.match(manifest.interface.longDescription,/Goal-task automatic management/u);
});

test('the installer-facing marketplace and plugin names are GTAM',()=>{
 const marketplace=JSON.parse(fs.readFileSync(marketplaceFile,'utf8'));
 assert.equal(marketplace.name,'gtam-local');
 assert.equal(marketplace.interface.displayName,'GTAM 本地安装包');
 assert.equal(marketplace.plugins[0].name,'GTAM');
});

test('the installer performs an explicit old-identity drain before installing GTAM',()=>{
 const installer=fs.readFileSync(path.join(packagingRoot,'Install.ps1'),'utf8');
 assert.match(installer,/compact-on-trigger/u);
 assert.match(installer,/compact-on-trigger-local/u);
 assert.match(installer,/GTAM@gtam-local/u);
 assert.match(installer,/upgrade-drain\.ps1/u);
 assert.match(installer,/COMPACT_TRIGGER_CONFIG/u);
 assert.match(installer,/COMPACT_TRIGGER_DATA/u);
});
