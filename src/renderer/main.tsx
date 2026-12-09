import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { App } from './App';
import { SpacefoldErrorBoundary } from './components/ui';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <SpacefoldErrorBoundary fullScreen title="Spacefold Desk 渲染异常" resetLabel="重试加载">
        <App />
      </SpacefoldErrorBoundary>
    </StrictMode>,
  );
}
