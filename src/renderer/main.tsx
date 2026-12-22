import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { SpacefoldErrorBoundary } from './components/ui';
import { VaultQuickAccessApp } from './features/vault/VaultQuickAccessApp';

const isQuickVault = window.location.hash === '#quick-vault';
if (isQuickVault) {
  document.documentElement.classList.add('dark');
}

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <SpacefoldErrorBoundary
        fullScreen
        title={isQuickVault ? 'Spacefold 密码库快速访问异常' : 'Spacefold Desk 渲染异常'}
        resetLabel="重试加载"
      >
        {isQuickVault ? <VaultQuickAccessApp /> : <App />}
      </SpacefoldErrorBoundary>
    </StrictMode>,
  );
}
