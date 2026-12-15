const fs=require('node:fs');
const path=require('node:path');

const pluginRoot=path.resolve(__dirname,'../..');
const sourcePackaging=path.join(pluginRoot,'packaging');
const packageRoot=fs.existsSync(sourcePackaging)?pluginRoot:path.resolve(pluginRoot,'..');
const packagingRoot=fs.existsSync(sourcePackaging)?sourcePackaging:packageRoot;
const marketplaceFile=fs.existsSync(path.join(packagingRoot,'marketplace.json'))
 ?path.join(packagingRoot,'marketplace.json')
 :path.join(packageRoot,'.agents','plugins','marketplace.json');

module.exports={pluginRoot,packagingRoot,marketplaceFile};
