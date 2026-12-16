import React, { useEffect, useRef, useState } from 'react';
import { dismissToast, subscribeToasts } from '../utils/toast.js';

async function copyToastText(text) {
  const value = String(text || '');
  if (!value) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // 降级
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = value;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  try {
    return document.execCommand('copy');
  } finally {
    document.body.removeChild(textarea);
  }
}

const TOAST_ICON_MAP = {
  success: '✓',
  error: '!',
  warning: '!',
  info: 'i'
};

function ToastItem({ item }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  const remainingRef = useRef(item.duration);
  const startedAtRef = useRef(0);

  function clearTimer() {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }

  function startTimer(delayMs) {
    clearTimer();
    if (!delayMs || delayMs <= 0) return;
    remainingRef.current = delayMs;
    startedAtRef.current = Date.now();
    timerRef.current = window.setTimeout(() => {
      dismissToast(item.id);
    }, delayMs);
  }

  useEffect(() => {
    if (item.duration > 0) {
      startTimer(item.duration);
    } else {
      clearTimer();
    }
    return clearTimer;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.id, item.duration, item.updatedAt]);

  function handleMouseEnter() {
    if (item.duration <= 0 || !timerRef.current) return;
    const elapsed = Date.now() - startedAtRef.current;
    remainingRef.current = Math.max(400, remainingRef.current - elapsed);
    clearTimer();
  }

  function handleMouseLeave() {
    if (item.duration <= 0) return;
    startTimer(remainingRef.current);
  }

  async function handleCopy() {
    const ok = await copyToastText(item.message);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }

  return (
    <div
      className={`toast-card toast-card-${item.type}`}
      role={item.type === 'error' ? 'alert' : 'status'}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <span className="toast-icon" aria-hidden="true">
        {TOAST_ICON_MAP[item.type] || 'i'}
      </span>
      <div className="toast-content">{item.message}</div>
      <div className="toast-actions">
        {item.type === 'error' ? (
          <button
            type="button"
            className="toast-action-btn"
            onClick={handleCopy}
            title="复制错误信息"
          >
            {copied ? '已复制' : '复制'}
          </button>
        ) : null}
        <button
          type="button"
          className="toast-close-btn"
          onClick={() => dismissToast(item.id)}
          title="关闭通知"
          aria-label="关闭通知"
        >
          ×
        </button>
      </div>
    </div>
  );
}

/**
 * 全局右上角悬浮通知容器：挂载在应用顶层，不占用任何页面 DOM 流。
 */
export function ToastCenter() {
  const [items, setItems] = useState([]);

  useEffect(() => subscribeToasts(setItems), []);

  if (items.length === 0) return null;

  return (
    <div className="toast-stack" aria-live="polite" aria-label="系统通知">
      {items.map((item) => (
        <ToastItem key={item.id} item={item} />
      ))}
    </div>
  );
}
