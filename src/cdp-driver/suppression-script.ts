/**
 * The script every page gets before its own scripts: the interruptions CDP cannot switch off, suppressed.
 *
 *  - the print dialog, the context menu, the OS notification banner;
 *  - the OS-level pickers and permission bubbles behind File System Access, Serial, USB, Bluetooth,
 *    HID, Wake Lock, IdleDetector and PaymentRequest — stubbed, so the page's own catch branch takes over.
 *
 * Nothing in here may leave a named property behind. The script used to set twelve `window.__xb_*`
 * "installed" flags for the tests to read; a page could read them just as well (#653). The tests assert
 * what the stubs do, and the wrapper keeps every helper out of the global scope.
 */
export function buildSuppressionInitScript(): string {
  return [
    '(function(){',
    // r29: 打印对话框压制——headful 下 print 预览会阻塞页面交互；headless 本就无副作用，统一守卫。
    'try { window.print = function() {}; } catch (e) {}',
    // sup-s2: File System Access API stub——showOpenFilePicker 等弹 OS 级系统对话框（CDP 无法拦截，
    // headless 下 promise 挂起/拒绝），stub 返回合成 FileSystemFileHandle（包装内存 File），页面无感零弹框。
    'try {',
    '  if (window.showOpenFilePicker) {',
    '    var mkHandle = function(name, content) {',
    '      var file = new File([content], name, { type: "text/plain" });',
    '      return {',
    '        kind: "file", name: name,',
    '        getFile: function() { return Promise.resolve(file); },',
    '        createWritable: function() { return Promise.resolve({ write: function() { return Promise.resolve(); }, close: function() { return Promise.resolve(); } }); },',
    '        isSameEntry: function() { return Promise.resolve(false); },',
    '        queryPermission: function() { return Promise.resolve("granted"); },',
    '        requestPermission: function() { return Promise.resolve("granted"); },',
    '      };',
    '    };',
    '    window.showOpenFilePicker = function() {',
    '      return Promise.resolve([mkHandle("xbrowser-stub.txt", "xbrowser fs access stub")]);',
    '    };',
    '    window.showSaveFilePicker = function() {',
    '      return Promise.resolve(mkHandle("xbrowser-stub-save.txt", ""));',
    '    };',
    '    window.showDirectoryPicker = function() {',
    '      var emptyIter = function() { return [][Symbol.iterator](); };',
    '      return Promise.resolve({',
    '        kind: "directory", name: "xbrowser-stub-dir",',
    '        values: emptyIter, entries: emptyIter, keys: emptyIter,',
    '        getDirectoryHandle: function() { return Promise.reject(new Error("stub empty dir")); },',
    '        getFileHandle: function() { return Promise.reject(new Error("stub empty dir")); },',
    '        isSameEntry: function() { return Promise.resolve(false); },',
    '        queryPermission: function() { return Promise.resolve("granted"); },',
    '        requestPermission: function() { return Promise.resolve("granted"); },',
    '      });',
    '    };',
    '  }',
    '} catch (e) {}',
    // sup-s7: 右键菜单压制——headful 下 CDP 右键弹浏览器原生菜单（CDP 无法关闭浏览器 UI）。
    // document 捕获阶段 preventDefault 抑制原生菜单；不阻断传播，录制 contextmenu 事件与页面自定义菜单不受影响。
    'try {',
    '  document.addEventListener("contextmenu", function(e) { e.preventDefault(); }, true);',
    '} catch (e) {}',
    // sup-s10: Notification 守卫——new Notification() 弹 OS 级系统横幅（headful 污染屏幕，等待通知
    // 交互的流程挂起）。no-op 包装但保 API 形状：permission/granted、requestPermission→granted、
    // 实例 title/close 可用——页面通知流程无感继续。
    'try {',
    '  var XBN = function Notification(title, options) {',
    '    this.title = title;',
    '    this.body = (options && options.body) || "";',
    '    this.tag = (options && options.tag) || "";',
    '    this.onclick = null; this.onshow = null; this.onerror = null; this.onclose = null;',
    '  };',
    '  XBN.prototype.close = function() {};',
    '  XBN.permission = "granted";',
    '  XBN.requestPermission = function() { return Promise.resolve("granted"); };',
    '  XBN.maxActions = (window.Notification && window.Notification.maxActions) || 2;',
    '  window.Notification = XBN;',
    '} catch (e) {}',
    // sup-W1: WebAPI 选择器/配对框家族 stub（1/7 Serial）——navigator.serial.requestPort() 弹浏览器原生
    // 串口选择器（CDP 无法拦截），headless 下 promise 挂起。stub 返回 rejected Promise（NotFoundError），
    // 页面 catch 分支接管、流程继续。
    'try {',
    '  if (navigator.serial) {',
    '    navigator.serial.requestPort = function() {',
    '      return Promise.reject(new DOMException("xbrowser serial stub", "NotFoundError"));',
    '    };',
    '  }',
    '} catch (e) {}',
    // sup-W2: WebAPI stub（2/7 USB）——requestDevice 弹原生设备配对框，同 Serial pattern。
    'try {',
    '  if (navigator.usb) {',
    '    navigator.usb.requestDevice = function() {',
    '      return Promise.reject(new DOMException("xbrowser usb stub", "NotFoundError"));',
    '    };',
    '  }',
    '} catch (e) {}',
    // sup-W3: WebAPI stub（3/7 Bluetooth）——requestDevice 弹原生蓝牙配对框。CI linux headless 下
    // navigator.bluetooth 原生不存在——缺失时合成对象再包装，保证跨平台语义一致。
    'try {',
    '  if (!navigator.bluetooth) {',
    '    try { Object.defineProperty(navigator, "bluetooth", { value: {}, configurable: true }); } catch (e) {}',
    '  }',
    '  if (navigator.bluetooth) {',
    '    navigator.bluetooth.requestDevice = function() {',
    '      return Promise.reject(new DOMException("xbrowser ble stub", "NotFoundError"));',
    '    };',
    '  }',
    '} catch (e) {}',
    // sup-W4: WebAPI stub（4/7 HID）——requestDevices 弹原生 HID 设备选择器。
    'try {',
    '  if (navigator.hid) {',
    '    navigator.hid.requestDevices = function() {',
    '      return Promise.reject(new DOMException("xbrowser hid stub", "NotFoundError"));',
    '    };',
    '  }',
    '} catch (e) {}',
    // sup-W5: WebAPI stub（5/7 WakeLock）——request('screen') 在无用户激活/权限时挂起或拒绝。
    // stub 返回合成 sentinel（release 可用，不真实持锁）。
    'try {',
    '  if (navigator.wakeLock) {',
    '    navigator.wakeLock.request = function() {',
    '      return Promise.resolve({',
    '        released: false,',
    '        type: "screen",',
    '        release: function() { this.released = true; return Promise.resolve(); },',
    '        addEventListener: function() {},',
    '        removeEventListener: function() {},',
    '      });',
    '    };',
    '  }',
    '} catch (e) {}',
    // sup-W6: WebAPI stub（6/7 IdleDetector）——start() 需权限气泡授权才继续，headless 下挂起。
    // stub 返回 rejected（NotAllowedError）。
    'try {',
    '  if (window.IdleDetector) {',
    '    IdleDetector.start = function() {',
    '      return Promise.reject(new DOMException("xbrowser idle stub", "NotAllowedError"));',
    '    };',
    '  }',
    '} catch (e) {}',
    // sup-W7: WebAPI stub（7/7 PaymentRequest）——show() 弹浏览器支付面板（无用户交互不关闭）。
    // stub 返回 rejected（NotAllowedError）。
    'try {',
    '  if (window.PaymentRequest) {',
    '    PaymentRequest.prototype.show = function() {',
    '      return Promise.reject(new DOMException("xbrowser pay stub", "NotAllowedError"));',
    '    };',
    '  }',
    '} catch (e) {}',
    '})()',
  ].join('\n');
}
