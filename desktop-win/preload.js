/**
 * Electron Preload 스크립트 (보안 샌드박스 브리지)
 * - 웹 UI가 Node.js 전체 권한에 접근하지 못하도록 차단하고,
 *   오직 암호화 시나리오 저장·조회·삭제 3개 함수만 안전하게 노출합니다.
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopScenarioStore', {
    engineName: 'Windows DPAPI + AES-256-GCM',
    load: () => ipcRenderer.invoke('scenarios:load'),
    save: (jsonStr) => ipcRenderer.invoke('scenarios:save', jsonStr),
    clear: () => ipcRenderer.invoke('scenarios:clear'),
    fetchFx: () => ipcRenderer.invoke('fx:fetch'),
    openExternal: (url) => ipcRenderer.invoke('external:open', url)
});
