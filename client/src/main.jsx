import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { MotionConfig } from 'motion/react';
import '@fontsource-variable/inter/wght.css';
import { App } from './App.jsx';
import { Backdrop } from './components/Backdrop.jsx';
import { ErrorBoundary } from './components/ErrorBoundary.jsx';
import { ToastProvider } from './components/Toast.jsx';
import { SPRING } from './motion.js';
import './styles/app.css';
import './styles/layout.css';
import './styles/screens.css';
import './styles/paper.css';

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <BrowserRouter>
      {/* "user" turns movement off for people who asked their system for less motion. */}
      <MotionConfig reducedMotion="user" transition={SPRING}>
        <Backdrop />
        <ToastProvider>
          <ErrorBoundary>
            <App />
          </ErrorBoundary>
        </ToastProvider>
      </MotionConfig>
    </BrowserRouter>
  </StrictMode>,
);
