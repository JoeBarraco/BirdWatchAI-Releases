// BirdWatchAI Community Feed — run a file as administrator, owned by a window
//
// Update now used to ask for elevation through a hidden PowerShell child
// (Start-Process -Verb RunAs). That child has no window and is not the
// foreground process, so Windows does not raise the UAC prompt in front of the
// person: it parks it as a flashing taskbar button, and Settings sits on
// "Installing…" with nothing visible happening.
//
// Calling ShellExecuteExW ourselves with the Settings window as the owner makes
// the request come from the window the person just clicked, so the prompt
// appears straight away. The call runs on koffi's worker thread (.async) so the
// main process keeps pumping messages while the prompt is up.

const SEE_MASK_NOASYNC = 0x00000100;
const SEE_MASK_NOCLOSEPROCESS = 0x00000040;
const SW_SHOWNORMAL = 1;

let api; // undefined = not tried, null = unavailable

function load() {
    if (api !== undefined) return api;
    try {
        const koffi = require('koffi');
        const shell32 = koffi.load('shell32.dll');
        const kernel32 = koffi.load('kernel32.dll');
        const SEI = koffi.struct('SHELLEXECUTEINFOW', {
            cbSize: 'uint32',
            fMask: 'uint32',
            hwnd: 'uintptr',
            lpVerb: 'str16',
            lpFile: 'str16',
            lpParameters: 'str16',
            lpDirectory: 'str16',
            nShow: 'int',
            hInstApp: 'uintptr',
            lpIDList: 'uintptr',
            lpClass: 'str16',
            hkeyClass: 'uintptr',
            dwHotKey: 'uint32',
            hIconOrMonitor: 'uintptr',
            hProcess: 'uintptr',
        });
        api = {
            SEI,
            size: koffi.sizeof(SEI),
            ShellExecuteExW: shell32.func('__stdcall', 'ShellExecuteExW', 'bool',
                [koffi.inout(koffi.pointer(SEI))]),
            CloseHandle: kernel32.func('__stdcall', 'CloseHandle', 'bool', ['uintptr']),
        };
    } catch (err) {
        console.error('[elevate] Win32 bindings unavailable:', err.message);
        api = null;
    }
    return api;
}

function available() {
    return !!load();
}

// Run `file` with `params` elevated, the prompt owned by `hwnd` (a BigInt, or
// null for none). Resolves true once the process has started, false if the
// person declined or Windows refused.
function runAs(file, params, dir, hwnd) {
    const a = load();
    if (!a) return Promise.resolve(false);
    const info = {
        cbSize: a.size,
        fMask: SEE_MASK_NOASYNC | SEE_MASK_NOCLOSEPROCESS,
        hwnd: hwnd || 0n,
        lpVerb: 'runas',
        lpFile: file,
        lpParameters: params || null,
        lpDirectory: dir || null,
        nShow: SW_SHOWNORMAL,
        hInstApp: 0, lpIDList: 0, lpClass: null, hkeyClass: 0,
        dwHotKey: 0, hIconOrMonitor: 0, hProcess: 0,
    };
    return new Promise((resolve) => {
        try {
            a.ShellExecuteExW.async(info, (err, ok) => {
                if (info.hProcess) { try { a.CloseHandle(info.hProcess); } catch { /* ignore */ } }
                resolve(!err && !!ok);
            });
        } catch (err) {
            console.error('[elevate] ShellExecuteExW failed:', err.message);
            resolve(false);
        }
    });
}

module.exports = { available, runAs };
