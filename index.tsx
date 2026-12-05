import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/source-serif-4';
import '@fontsource-variable/source-serif-4/wght-italic.css';
import '@fontsource-variable/jetbrains-mono';
import './components/nbins/pg-design-system.css';
import './components/nbins/pahub-nbins.css';
import './components/nbins/inventory.css';
import './components/nbins/log.css';
import './components/nbins/tracker.css';
import './components/nbins/comments.css';
import './components/nbins/config.css';
import './index.css'; // Tailwind entry (index.css: @import "tailwindcss")
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ToastProvider } from './components/nbins/Toast';
import { enableTouchActiveStates } from './components/nbins/motion';

enableTouchActiveStates();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <ErrorBoundary>
      <ToastProvider>
        <App />
      </ToastProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
