import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles.css';
import './client-card-overflow.css';
import './dropdown.css';
import './styles/demo.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

// Keep the branded HTML boot surface visible until React has had a frame to paint.
requestAnimationFrame(() => {
  const bootScreen = document.getElementById('boot-screen');
  if (!bootScreen) return;
  bootScreen.classList.add('is-ready');
  window.setTimeout(() => bootScreen.remove(), 520);
});
