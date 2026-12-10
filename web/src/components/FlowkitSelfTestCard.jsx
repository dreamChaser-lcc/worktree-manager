import React, { useEffect, useMemo, useState } from 'react';
import { formatDateTimeText } from '../utils/format-date-time.js';

/** 判断字符串是否为可直接新标签打开的 http(s) 地址 */
function isHttpUrl(urlText) {
  if (typeof urlText !== 'string') return false;
  return /^https?:\/\/\S+/i.test(urlText.trim());
}

/** 复制文本到剪贴板，兼容非 HTTPS 局域网环境 */
async function copyTextToClipboard(textValue) {
  const normalizedText = String(textValue ?? '');
  if (!normalizedText) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(normalizedText);
      return true;
    } catch {
      // 某些局域网非 HTTPS 场景会拒绝 clipboard API，走降级方案
    }
  }
  const textareaElement = document.createElement('textarea');
  textareaElement.value = normalizedText;
  textareaElement.setAttribute('readonly', 'readonly');
  textareaElement.style.position = 'fixed';
  textareaElement.style.opacity = '0';
  document.body.appendChild(textareaElement);
  textareaElement.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } finally {
    document.body.removeChild(textareaElement);
  }
  return copied;
}

function readCheckedItemSet(taskId) {
  if (!taskId) return {};
  try {
    const rawValue = window.localStorage.getItem(`flowkitSelfTestChecked:${taskId}`);
    const parsedValue = rawValue ? JSON.parse(rawValue) : {};
    return parsedValue && typeof parsedValue === 'object' ? parsedValue : {};
  } catch {
    return {};
  }
}

function saveCheckedItemSet(taskId, checkedMap) {
  if (!taskId) return;
  try {
    window.localStorage.setItem(`flowkitSelfTestChecked:${taskId}`, JSON.stringify(checkedMap));
  } catch {
    // 忽略隐私模式或配额异常
  }
}

/**
 * 自测信息交互卡片：渲染 self-test.json，提供一键打开 URL、一键复制账号/凭据、
 * 敏感凭据掩码显隐、按轮次分组的核心自测要点勾选。
 */
export function FlowkitSelfTestCard({ taskId, rawContent }) {
  const [copiedKey, setCopiedKey] = useState('');
  const [revealedSecretMap, setRevealedSecretMap] = useState({});
  const [checkedItemMap, setCheckedItemMap] = useState(() => readCheckedItemSet(taskId));
  const [expandedRoundMap, setExpandedRoundMap] = useState({});

  useEffect(() => {
    setCheckedItemMap(readCheckedItemSet(taskId));
    setRevealedSecretMap({});
    setCopiedKey('');
  }, [taskId]);

  const parsedResult = useMemo(() => {
    try {
      const dataObject = JSON.parse(rawContent || '{}');
      if (!dataObject || typeof dataObject !== 'object' || Array.isArray(dataObject)) {
        return { error: 'self-test.json 根节点必须是对象', data: null };
      }
      return { error: null, data: dataObject };
    } catch (parseError) {
      return { error: `self-test.json 解析失败：${parseError.message}`, data: null };
    }
  }, [rawContent]);

  const sortedChecklistList = useMemo(() => {
    const rawList = Array.isArray(parsedResult.data?.checklists) ? parsedResult.data.checklists : [];
    return [...rawList].sort((firstGroup, secondGroup) => Number(secondGroup.round || 0) - Number(firstGroup.round || 0));
  }, [parsedResult.data]);

  // 默认只展开最新一轮的自测要点
  useEffect(() => {
    if (sortedChecklistList.length === 0) {
      setExpandedRoundMap({});
      return;
    }
    const latestRoundKey = String(sortedChecklistList[0].round ?? 0);
    setExpandedRoundMap({ [latestRoundKey]: true });
  }, [taskId, sortedChecklistList]);

  async function handleCopy(key, textValue) {
    const copied = await copyTextToClipboard(textValue);
    if (!copied) return;
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((currentKey) => (currentKey === key ? '' : currentKey));
    }, 1500);
  }

  function handleToggleSecret(secretKey) {
    setRevealedSecretMap((previousMap) => ({
      ...previousMap,
      [secretKey]: !previousMap[secretKey]
    }));
  }

  function handleToggleChecklistItem(itemStorageKey) {
    setCheckedItemMap((previousMap) => {
      const nextMap = { ...previousMap, [itemStorageKey]: !previousMap[itemStorageKey] };
      saveCheckedItemSet(taskId, nextMap);
      return nextMap;
    });
  }

  function handleResetChecklist(roundKey, itemKeyList) {
    setCheckedItemMap((previousMap) => {
      const nextMap = { ...previousMap };
      for (const itemKey of itemKeyList) {
        delete nextMap[itemKey];
      }
      saveCheckedItemSet(taskId, nextMap);
      return nextMap;
    });
    setExpandedRoundMap((previousMap) => ({ ...previousMap, [roundKey]: true }));
  }

  function handleToggleRound(roundKey) {
    setExpandedRoundMap((previousMap) => ({
      ...previousMap,
      [roundKey]: !previousMap[roundKey]
    }));
  }

  if (parsedResult.error) {
    return (
      <div className="flowkit-selftest">
        <div className="alert-error">{parsedResult.error}</div>
        <pre className="flowkit-selftest-raw">{rawContent}</pre>
      </div>
    );
  }

  const data = parsedResult.data;
  const safetyNoteList = Array.isArray(data.safetyNotes) ? data.safetyNotes.filter(Boolean) : [];
  const prerequisiteList = Array.isArray(data.prerequisites) ? data.prerequisites.filter(Boolean) : [];
  const entryList = Array.isArray(data.entries) ? data.entries : [];
  const accountList = Array.isArray(data.accounts) ? data.accounts : [];
  const isEmpty =
    safetyNoteList.length === 0 &&
    prerequisiteList.length === 0 &&
    entryList.length === 0 &&
    accountList.length === 0 &&
    sortedChecklistList.length === 0;

  if (isEmpty) {
    return (
      <div className="flowkit-selftest">
        <div className="flowkit-selftest-empty">
          <p className="flowkit-selftest-empty-title">还没有填充自测信息</p>
          <p className="form-hint">
            flowkit 会在方案阶段（P2）预填骨架、在验收（P5）或缺陷验证完成后自动补齐可一键访问的地址、测试账号和自测要点；你也可以点右上角「在编辑器中打开」手动补充。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flowkit-selftest">
      {data.updatedAt ? (
        <div className="flowkit-selftest-updated">更新于 {formatDateTimeText(data.updatedAt)}</div>
      ) : null}

      {safetyNoteList.length > 0 ? (
        <section className="flowkit-selftest-banner flowkit-selftest-banner-danger">
          <h4 className="flowkit-selftest-banner-title">测试安全约定（操作红线）</h4>
          <ul className="flowkit-selftest-banner-list">
            {safetyNoteList.map((noteText, noteIndex) => (
              <li key={noteIndex}>{noteText}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {prerequisiteList.length > 0 ? (
        <section className="flowkit-selftest-banner flowkit-selftest-banner-warning">
          <h4 className="flowkit-selftest-banner-title">前置条件 / 造数说明</h4>
          <ul className="flowkit-selftest-banner-list">
            {prerequisiteList.map((itemText, itemIndex) => (
              <li key={itemIndex}>{itemText}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {entryList.length > 0 ? (
        <section className="flowkit-selftest-section">
          <h4 className="flowkit-selftest-section-title">访问入口（{entryList.length}）</h4>
          <div className="flowkit-selftest-card-grid">
            {entryList.map((entryItem, entryIndex) => {
              const urlText = String(entryItem.url || '').trim();
              const canOpen = isHttpUrl(urlText);
              const urlCopyKey = `entry-url:${entryIndex}`;
              const navCopyKey = `entry-nav:${entryIndex}`;
              return (
                <article key={entryIndex} className="flowkit-selftest-card">
                  <div className="flowkit-selftest-card-header">
                    <div className="flowkit-selftest-card-title-row">
                      <span className="flowkit-selftest-card-title">
                        {entryItem.label || `入口 ${entryIndex + 1}`}
                      </span>
                      {entryItem.env ? <span className="flowkit-selftest-tag">{entryItem.env}</span> : null}
                      {entryItem.round ? (
                        <span className="flowkit-selftest-tag flowkit-selftest-tag-muted">第 {entryItem.round} 轮</span>
                      ) : null}
                    </div>
                    <div className="flowkit-selftest-card-actions">
                      {canOpen ? (
                        <a
                          href={urlText}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="button-primary flowkit-selftest-btn"
                        >
                          打开页面 ↗
                        </a>
                      ) : null}
                      {urlText ? (
                        <button
                          type="button"
                          className="button-secondary flowkit-selftest-btn"
                          onClick={() => handleCopy(urlCopyKey, urlText)}
                        >
                          {copiedKey === urlCopyKey ? '已复制' : canOpen ? '复制链接' : '复制路由'}
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {urlText ? (
                    <div className="flowkit-selftest-url" title={urlText}>
                      {urlText}
                    </div>
                  ) : null}
                  {entryItem.navPath ? (
                    <div className="flowkit-selftest-meta-row">
                      <span className="flowkit-selftest-meta-label">菜单路径</span>
                      <span className="flowkit-selftest-meta-value">{entryItem.navPath}</span>
                      <button
                        type="button"
                        className="button-ghost flowkit-selftest-copy-mini"
                        onClick={() => handleCopy(navCopyKey, entryItem.navPath)}
                      >
                        {copiedKey === navCopyKey ? '已复制' : '复制'}
                      </button>
                    </div>
                  ) : null}
                  {entryItem.note ? <p className="flowkit-selftest-note">{entryItem.note}</p> : null}
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {accountList.length > 0 ? (
        <section className="flowkit-selftest-section">
          <h4 className="flowkit-selftest-section-title">环境与测试账号（{accountList.length}）</h4>
          <div className="flowkit-selftest-card-grid">
            {accountList.map((accountItem, accountIndex) => {
              const fieldList = [
                { key: 'tenantId', label: '租户 ID', value: accountItem.tenantId },
                { key: 'customerId', label: '客户 ID', value: accountItem.customerId },
                { key: 'userId', label: '用户 ID', value: accountItem.userId },
                { key: 'account', label: '登录账号', value: accountItem.account },
                { key: 'role', label: '身份/角色', value: accountItem.role },
                { key: 'loginMethod', label: '登录方式', value: accountItem.loginMethod },
                { key: 'source', label: '信息来源', value: accountItem.source }
              ].filter((fieldItem) => String(fieldItem.value || '').trim());

              const credentials = accountItem.credentials && typeof accountItem.credentials === 'object'
                ? accountItem.credentials
                : {};
              const secretList = [
                { key: 'password', label: '密码', value: credentials.password },
                { key: 'token', label: 'Token', value: credentials.token },
                { key: 'cookie', label: 'Cookie', value: credentials.cookie }
              ].filter((secretItem) => String(secretItem.value || '').trim());

              return (
                <article key={accountIndex} className="flowkit-selftest-card">
                  <div className="flowkit-selftest-card-header">
                    <div className="flowkit-selftest-card-title-row">
                      <span className="flowkit-selftest-card-title">
                        {accountItem.label || `账号 ${accountIndex + 1}`}
                      </span>
                      {accountItem.env ? <span className="flowkit-selftest-tag">{accountItem.env}</span> : null}
                      {accountItem.round ? (
                        <span className="flowkit-selftest-tag flowkit-selftest-tag-muted">第 {accountItem.round} 轮</span>
                      ) : null}
                    </div>
                  </div>
                  {fieldList.length > 0 ? (
                    <dl className="flowkit-selftest-kv-grid">
                      {fieldList.map((fieldItem) => {
                        const fieldCopyKey = `acc:${accountIndex}:${fieldItem.key}`;
                        return (
                          <div key={fieldItem.key} className="flowkit-selftest-kv-item">
                            <dt className="flowkit-selftest-meta-label">{fieldItem.label}</dt>
                            <dd className="flowkit-selftest-kv-value">
                              <span className="flowkit-selftest-kv-text">{fieldItem.value}</span>
                              <button
                                type="button"
                                className="button-ghost flowkit-selftest-copy-mini"
                                onClick={() => handleCopy(fieldCopyKey, fieldItem.value)}
                              >
                                {copiedKey === fieldCopyKey ? '已复制' : '复制'}
                              </button>
                            </dd>
                          </div>
                        );
                      })}
                    </dl>
                  ) : null}
                  {secretList.length > 0 ? (
                    <div className="flowkit-selftest-secrets">
                      {secretList.map((secretItem) => {
                        const secretKey = `secret:${accountIndex}:${secretItem.key}`;
                        const isRevealed = Boolean(revealedSecretMap[secretKey]);
                        return (
                          <div key={secretItem.key} className="flowkit-selftest-secret-row">
                            <span className="flowkit-selftest-meta-label">{secretItem.label}</span>
                            <code className="flowkit-selftest-secret-value">
                              {isRevealed ? secretItem.value : '••••••••••••'}
                            </code>
                            <div className="flowkit-selftest-secret-actions">
                              <button
                                type="button"
                                className="button-ghost flowkit-selftest-copy-mini"
                                onClick={() => handleToggleSecret(secretKey)}
                              >
                                {isRevealed ? '隐藏' : '显示'}
                              </button>
                              <button
                                type="button"
                                className="button-ghost flowkit-selftest-copy-mini"
                                onClick={() => handleCopy(secretKey, secretItem.value)}
                              >
                                {copiedKey === secretKey ? '已复制' : '复制'}
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : null}
                  {accountItem.note ? <p className="flowkit-selftest-note">{accountItem.note}</p> : null}
                </article>
              );
            })}
          </div>
        </section>
      ) : null}

      {sortedChecklistList.length > 0 ? (
        <section className="flowkit-selftest-section">
          <h4 className="flowkit-selftest-section-title">核心自测要点（本机勾选，不改源文件）</h4>
          <div className="flowkit-selftest-round-list">
            {sortedChecklistList.map((groupItem, groupIndex) => {
              const roundKey = String(groupItem.round ?? groupIndex);
              const isExpanded = Boolean(expandedRoundMap[roundKey]);
              const itemList = Array.isArray(groupItem.items) ? groupItem.items : [];
              const itemStorageKeyList = itemList.map((item, itemIndex) => `${roundKey}:${item.id || itemIndex}`);
              const checkedCount = itemStorageKeyList.filter((key) => checkedItemMap[key]).length;
              const roundTypeLabel = groupItem.roundType === 'bug' ? '缺陷修复' : '需求开发';

              return (
                <div key={roundKey} className="flowkit-selftest-round">
                  <div className="flowkit-selftest-round-header">
                    <button
                      type="button"
                      className="flowkit-selftest-round-toggle"
                      onClick={() => handleToggleRound(roundKey)}
                      aria-expanded={isExpanded}
                    >
                      <span className="flowkit-selftest-round-arrow">{isExpanded ? '▾' : '▸'}</span>
                      <span className="flowkit-selftest-round-title">
                        第 {groupItem.round || groupIndex + 1} 轮 · {groupItem.roundTitle || roundTypeLabel}
                      </span>
                      <span className="flowkit-selftest-tag flowkit-selftest-tag-muted">{roundTypeLabel}</span>
                      <span className="flowkit-selftest-round-progress">
                        {checkedCount} / {itemList.length}
                      </span>
                    </button>
                    {checkedCount > 0 ? (
                      <button
                        type="button"
                        className="button-ghost flowkit-selftest-copy-mini"
                        onClick={() => handleResetChecklist(roundKey, itemStorageKeyList)}
                      >
                        重置勾选
                      </button>
                    ) : null}
                  </div>
                  {isExpanded ? (
                    <ul className="flowkit-selftest-checklist">
                      {itemList.map((checkItem, itemIndex) => {
                        const storageKey = `${roundKey}:${checkItem.id || itemIndex}`;
                        const isChecked = Boolean(checkedItemMap[storageKey]);
                        return (
                          <li
                            key={storageKey}
                            className={
                              isChecked
                                ? 'flowkit-selftest-check-item flowkit-selftest-check-item-done'
                                : 'flowkit-selftest-check-item'
                            }
                          >
                            <label className="flowkit-selftest-check-label">
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() => handleToggleChecklistItem(storageKey)}
                              />
                              <div className="flowkit-selftest-check-body">
                                <div className="flowkit-selftest-check-title-row">
                                  {checkItem.id ? (
                                    <span className="flowkit-selftest-check-id">{checkItem.id}</span>
                                  ) : null}
                                  <span className="flowkit-selftest-check-title">{checkItem.title}</span>
                                  {checkItem.entryLabel ? (
                                    <span className="flowkit-selftest-tag flowkit-selftest-tag-muted">
                                      {checkItem.entryLabel}
                                    </span>
                                  ) : null}
                                </div>
                                {checkItem.expected ? (
                                  <p className="flowkit-selftest-check-expected">预期：{checkItem.expected}</p>
                                ) : null}
                              </div>
                            </label>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </div>
              );
            })}
          </div>
        </section>
      ) : null}
    </div>
  );
}
