import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/source-serif-4';
import '@fontsource-variable/source-serif-4/wght-italic.css';
import '@fontsource-variable/jetbrains-mono';
import './pg-design-system.css';
import './inventory-demo.css';
import { ToastProvider } from './components/Toast';
import { enableTouchActiveStates } from './components/motion';
import { InventoryDemoApp } from './InventoryDemoApp';

enableTouchActiveStates();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Could not find root element to mount PAhub Inventory Demo');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <ToastProvider>
      <InventoryDemoApp />
    </ToastProvider>
  </React.StrictMode>
);
