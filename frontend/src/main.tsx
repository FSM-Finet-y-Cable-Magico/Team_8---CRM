import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { PublicSignaturePage } from './features/contracts/PublicSignaturePage';
import { PublicUserAccessPage } from './features/users/PublicUserAccessPage';
import { LOGIN_PATH } from './lib/session';
import './styles.css';
import './responsive.css';

const path = window.location.pathname;
const page = path === '/firmar' ? <PublicSignaturePage />
  : path === '/definir-contrasena' ? <PublicUserAccessPage />
  : <App startAtLogin={path === LOGIN_PATH} />;

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {page}
  </React.StrictMode>,
);
