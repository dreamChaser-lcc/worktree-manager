import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App.jsx';
import { applyThemeToDocument, resolveInitialTheme } from './utils/theme.js';
import './styles.css';

// 首屏先落主题，避免渲染完成后才切色造成的闪白
applyThemeToDocument(resolveInitialTheme());

createRoot(document.getElementById('root')).render(<App />);
