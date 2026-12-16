'use strict';

const fs = require('fs');
const { spawn } = require('child_process');
const { runCapture } = require('./runner');

/**
 * 在资源管理器中打开目录（可选选中某个文件），保持 4 级兜底与无 windowsHide。
 */
function openFolder(dir, selectFile) {
  const attempts = [
    () => {
      const args = selectFile
        ? ['/c', 'start', '', 'explorer.exe', '/select,' + selectFile]
        : ['/c', 'start', '', dir];
      const p = spawn('cmd.exe', args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: false });
      p.on('error', () => {});
      p.unref();
    },
    () => {
      const args = selectFile ? ['/select,' + selectFile] : [dir];
      const p = spawn('explorer.exe', args, { detached: true, stdio: 'ignore' });
      p.on('error', () => {});
      p.unref();
    },
    () => {
      const p = spawn('rundll32.exe', ['shell32.dll,OpenAs_RunDLL', dir], { detached: true, stdio: 'ignore' });
      p.on('error', () => {});
      p.unref();
    },
    () => {
      const p = spawn('powershell.exe',
        ['-NoProfile', '-Command', `Start-Process explorer.exe -ArgumentList '${String(dir).replace(/'/g, "''")}'`],
        { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => {});
      p.unref();
    }
  ];

  const tried = [];
  for (let i = 0; i < attempts.length; i++) {
    try {
      attempts[i]();
      tried.push(i + 1);
      return { ok: true, dir, method: i + 1 };
    } catch (e) {
      tried.push(`#${i + 1} 失败: ${e.message}`);
    }
  }
  return { ok: false, dir, tried: tried.join(' | '), error: '无法打开资源管理器，请手动打开该目录' };
}

function openFile(file) {
  const attempts = [
    () => {
      const p = spawn('cmd.exe', ['/c', 'start', '', file], { detached: true, stdio: 'ignore' });
      p.on('error', () => {});
      p.unref();
    },
    () => {
      const p = spawn('rundll32.exe', ['shell32.dll,ShellExec_RunDLL', file], { detached: true, stdio: 'ignore' });
      p.on('error', () => {});
      p.unref();
    },
    () => {
      const q = String(file).replace(/'/g, "''");
      const p = spawn('powershell.exe',
        ['-NoProfile', '-Command', `Start-Process -FilePath '${q}'`],
        { detached: true, stdio: 'ignore', windowsHide: true });
      p.on('error', () => {});
      p.unref();
    }
  ];
  for (let i = 0; i < attempts.length; i++) {
    try {
      attempts[i]();
      return { ok: true, method: i + 1 };
    } catch (e) {}
  }
  return { ok: false, error: '无法打开该文件' };
}

async function pickDirectory(initialDir) {
  const safeInit = String(initialDir || '').replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms;',
    '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
    "$d.Description = '选择下载保存目录';",
    safeInit ? `if (Test-Path -LiteralPath '${safeInit}') { $d.SelectedPath = '${safeInit}' };` : '',
    "if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }"
  ].filter(Boolean).join(' ');

  const r = await runCapture('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], 120000);
  const picked = (r.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  if (picked && fs.existsSync(picked)) {
    return { ok: true, dir: picked };
  }
  return { ok: false, dir: '' };
}

module.exports = {
  openFolder,
  openFile,
  pickDirectory
};
