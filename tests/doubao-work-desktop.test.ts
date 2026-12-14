import assert from 'node:assert/strict';
import { posix, win32 } from 'node:path';
import test from 'node:test';
import { findDoubaoWork } from '../src/engine/providers/doubao-work-desktop';

function desktop(platform: NodeJS.Platform) {
  const path = platform === 'win32' ? win32 : posix;
  const home = platform === 'win32' ? 'C:\\Users\\Test User' : '/Users/Test User';
  const env: NodeJS.ProcessEnv = { PATH: path.join(home, 'bin') };
  const binaries = new Set<string>();
  const locate = () => findDoubaoWork({
    platform, home, env, path, isFile: (file, executable) => executable === true && binaries.has(file)
  });
  return { locate, home, env, binaries };
}

test('Doubao Work returns the Mac bundle only when its main binary is executable', () => {
  const { locate, home, binaries } = desktop('darwin');
  binaries.add('/Applications/Doubao.app/Contents/MacOS/Doubao');
  binaries.add(posix.join(home, 'bin', 'DoubaoWork'));
  assert.equal(locate(), null);
  const bundle = posix.join(home, 'Applications', 'DoubaoWork.app');
  binaries.add(posix.join(bundle, 'Contents', 'MacOS', 'DoubaoWork'));
  assert.equal(locate(), bundle);
  binaries.add('/Applications/DoubaoWork.app/Contents/MacOS/DoubaoWork');
  assert.equal(locate(), '/Applications/DoubaoWork.app');
});

test('Doubao Work on Windows prefers the launcher and recognizes the nested executable', () => {
  const { locate, env, home, binaries } = desktop('win32');
  const local = win32.join(home, 'AppData', 'Local');
  binaries.add(win32.join(local, 'Doubao', 'Application', 'app', 'Doubao.exe'));
  binaries.add(win32.join(home, 'bin', 'DoubaoWork.exe'));
  assert.equal(locate(), null);
  const nested = win32.join(local, 'DoubaoWork', 'Application', 'app', 'DoubaoWork.exe');
  binaries.add(nested);
  assert.equal(locate(), nested);
  env.LOCALAPPDATA = 'D:\\Local Data';
  const root = win32.join(env.LOCALAPPDATA, 'DoubaoWork', 'Application');
  const launcher = win32.join(root, 'DoubaoWork.exe');
  binaries.add(win32.join(root, 'app', 'DoubaoWork.exe'));
  binaries.add(launcher);
  assert.equal(locate(), launcher);
});

test('Doubao Work never probes relative paths, network shares or unsupported platforms', () => {
  for (const local of ['relative', 'C:relative', '\\local', '\\\\server\\share']) {
    assert.equal(findDoubaoWork({
      platform: 'win32', home: 'C:\\Users\\Test', env: { LOCALAPPDATA: local }, path: win32,
      isFile: () => assert.fail('Unexpected path probe')
    }), null);
  }
  assert.equal(findDoubaoWork({
    platform: 'linux', home: '/home/test', env: {}, path: posix, isFile: () => assert.fail('Unexpected path probe')
  }), null);
});
