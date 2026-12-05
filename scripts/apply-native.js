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

// 2. Patch AndroidManifest.xml with microphone foreground service + in-app update install permission
const manifestPath = path.join(androidMain, 'AndroidManifest.xml');
let manifest = fs.readFileSync(manifestPath, 'utf8');

const permissions = [
  'android.permission.INTERNET',
  'android.permission.RECORD_AUDIO',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MICROPHONE',
  'android.permission.WAKE_LOCK',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
  'android.permission.REQUEST_INSTALL_PACKAGES'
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

// 3. Ensure res/xml/file_paths.xml allows FileProvider to serve cache/updates/*.apk
const xmlDir = path.join(resDir, 'xml');
fs.mkdirSync(xmlDir, { recursive: true });
const filePathsXml = path.join(xmlDir, 'file_paths.xml');
if (fs.existsSync(filePathsXml)) {
  let fp = fs.readFileSync(filePathsXml, 'utf8');
  if (!fp.includes('cache-path')) {
    fp = fp.replace('</paths>', '    <cache-path name="updates" path="updates/" />\n</paths>');
    fs.writeFileSync(filePathsXml, fp, 'utf8');
    console.log('Added cache-path to file_paths.xml');
  } else if (!fp.includes('name="updates"')) {
    fp = fp.replace('</paths>', '    <cache-path name="updates" path="updates/" />\n</paths>');
    fs.writeFileSync(filePathsXml, fp, 'utf8');
    console.log('Added updates cache-path to file_paths.xml');
  }
} else {
  const defaultFp =
    '<?xml version="1.0" encoding="utf-8"?>\n' +
    '<paths xmlns:android="http://schemas.android.com/apk/res/android">\n' +
    '    <external-path name="my_images" path="." />\n' +
    '    <cache-path name="my_cache_images" path="." />\n' +
    '    <cache-path name="updates" path="updates/" />\n' +
    '</paths>\n';
  fs.writeFileSync(filePathsXml, defaultFp, 'utf8');
  console.log('Created file_paths.xml with updates cache-path');
}

// 4. Replace default Capacitor launcher icons with adorable Sheep PNG icons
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

// 5. Ensure Korean app name in strings.xml
const stringsPath = path.join(resDir, 'values', 'strings.xml');
if (fs.existsSync(stringsPath)) {
  let stringsXml = fs.readFileSync(stringsPath, 'utf8');
  stringsXml = stringsXml.replace(/<string name="app_name">[^<]*<\/string>/, '<string name="app_name">숨결</string>');
  stringsXml = stringsXml.replace(/<string name="title_activity_main">[^<]*<\/string>/, '<string name="title_activity_main">숨결</string>');
  fs.writeFileSync(stringsPath, stringsXml, 'utf8');
  console.log('Updated strings.xml app_name -> 숨결');
}

// 6. Patch android/app/build.gradle for auto-incrementing versionCode & fixed release signingConfig
const appGradlePath = path.join(root, 'android', 'app', 'build.gradle');
if (fs.existsSync(appGradlePath)) {
  let gradle = fs.readFileSync(appGradlePath, 'utf8');

  const runNum = parseInt(process.env.GITHUB_RUN_NUMBER || '1', 10) || 1;
  const versionCode = 100 + runNum;
  let baseVer = '8.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    if (pkg.version) baseVer = pkg.version.split('.').slice(0, 2).join('.');
  } catch (e) {}
  const versionName = `${baseVer}.${runNum}`;

  gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
  gradle = gradle.replace(/versionName\s+"[^"]*"/, `versionName "${versionName}"`);
  console.log(`Updated Gradle versionCode=${versionCode}, versionName=${versionName}`);

  const keystorePath = process.env.KEYSTORE_PATH || '';
  const keystorePass = process.env.KEYSTORE_PASSWORD || '';
  const keyAlias = process.env.KEY_ALIAS || 'sumgyeol';

  if (keystorePath && keystorePass && !gradle.includes('signingConfigs')) {
    const btMatch = gradle.match(/buildTypes\s*\{/);
    if (btMatch && btMatch.index != null) {
      const safePath = keystorePath.replace(/\\/g, '/');
      const signingBlock =
        `signingConfigs {\n` +
        `        release {\n` +
        `            storeFile file("${safePath}")\n` +
        `            storePassword "${keystorePass}"\n` +
        `            keyAlias "${keyAlias}"\n` +
        `            keyPassword "${keystorePass}"\n` +
        `        }\n` +
        `    }\n    `;
      const beforeBt = gradle.slice(0, btMatch.index);
      let afterBt = gradle.slice(btMatch.index);
      afterBt = afterBt.replace(/release\s*\{/, 'release {\n            signingConfig signingConfigs.release');
      gradle = beforeBt + signingBlock + afterBt;
      console.log('Injected fixed release signingConfig cleanly into buildTypes.release');
    } else {
      console.warn('Warning: buildTypes block not found in android/app/build.gradle');
    }
  }

  fs.writeFileSync(appGradlePath, gradle, 'utf8');
}

console.log('Native Android setup complete!');
