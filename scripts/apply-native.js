const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const androidMain = path.join(root, 'android', 'app', 'src', 'main');
const pkgJavaDir = path.join(androidMain, 'java', 'com', 'sumgyeol', 'sheep');
const srcJavaDir = path.join(root, 'native-android', 'java');
const srcIconsDir = path.join(root, 'native-android', 'icons');
const resDir = path.join(androidMain, 'res');

if (!fs.existsSync(androidMain)) {
  console.error('android/ folder not found. Run `npx cap add android` first.');
  process.exit(1);
}

// 1. Copy Java source files
fs.mkdirSync(pkgJavaDir, { recursive: true });
for (const file of fs.readdirSync(srcJavaDir)) {
  if (file.endsWith('.java')) {
    fs.copyFileSync(path.join(srcJavaDir, file), path.join(pkgJavaDir, file));
    console.log('Copied Java:', file);
  }
}

// 2. Patch AndroidManifest.xml with microphone foreground service + permissions
const manifestPath = path.join(androidMain, 'AndroidManifest.xml');
let manifest = fs.readFileSync(manifestPath, 'utf8');

const permissions = [
  'android.permission.RECORD_AUDIO',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MICROPHONE',
  'android.permission.WAKE_LOCK',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS'
];

for (const perm of permissions) {
  if (!manifest.includes(perm)) {
    manifest = manifest.replace(
      '</manifest>',
      `    <uses-permission android:name="${perm}" />\n</manifest>`
    );
  }
}

if (!manifest.includes('SnoreMonitorService')) {
  const serviceTag =
    '        <service\n' +
    '            android:name=".SnoreMonitorService"\n' +
    '            android:enabled="true"\n' +
    '            android:exported="false"\n' +
    '            android:foregroundServiceType="microphone" />\n';
  manifest = manifest.replace('</application>', serviceTag + '    </application>');
}
fs.writeFileSync(manifestPath, manifest, 'utf8');
console.log('Patched AndroidManifest.xml');

// 3. Replace default Capacitor launcher icons with adorable Sheep PNG icons
const anydpiDir = path.join(resDir, 'mipmap-anydpi-v26');
if (fs.existsSync(anydpiDir)) {
  fs.rmSync(anydpiDir, { recursive: true, force: true });
  console.log('Removed default adaptive icon XML so Sheep PNG icons are used');
}

for (const density of ['mipmap-mdpi', 'mipmap-hdpi', 'mipmap-xhdpi', 'mipmap-xxhdpi', 'mipmap-xxxhdpi']) {
  const srcD = path.join(srcIconsDir, density);
  const dstD = path.join(resDir, density);
  if (fs.existsSync(srcD)) {
    fs.mkdirSync(dstD, { recursive: true });
    for (const png of fs.readdirSync(srcD)) {
      if (png.endsWith('.png')) {
        fs.copyFileSync(path.join(srcD, png), path.join(dstD, png));
      }
    }
    console.log('Applied Sheep icons:', density);
  }
}

// 4. Ensure Korean app name in strings.xml
const stringsPath = path.join(resDir, 'values', 'strings.xml');
if (fs.existsSync(stringsPath)) {
  let stringsXml = fs.readFileSync(stringsPath, 'utf8');
  stringsXml = stringsXml.replace(/<string name="app_name">[^<]*<\/string>/, '<string name="app_name">숨결</string>');
  stringsXml = stringsXml.replace(/<string name="title_activity_main">[^<]*<\/string>/, '<string name="title_activity_main">숨결</string>');
  fs.writeFileSync(stringsPath, stringsXml, 'utf8');
  console.log('Updated strings.xml app_name -> 숨결');
}

console.log('Native Android setup complete!');
