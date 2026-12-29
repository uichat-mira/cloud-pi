import { useEffect, useRef, useState, type FormEvent } from "react";
import { HttpError, type ApiClient } from "../api/client";
import type { AdminModelInfo, ModelCreateInput, ModelDiscoverResult } from "../api/types";
import { describeNetworkError, type ErrorInfo } from "../lib/errors";
import { modelDiscoveryNotice, TOKEN_LIMIT_PRESETS, uniqueRegistryModelId } from "../lib/model-discovery";
import { errorInfo, isAbort } from "../lib/request-errors";
import { ErrorNotice } from "./ErrorNotice";

interface ModelManagerProps {
  api: ApiClient;
  onClose: () => void;
  onAuthLoss: () => Promise<void>;
  onModelsChanged: () => Promise<void>;
}

interface ModelFormState {
  name: string;
  modelId: string;
  baseUrl: string;
  apiKey: string;
  contextWindow: string;
  maxOutputTokens: string;
  supportsVision: boolean;
  enabled: boolean;
  isDefault: boolean;
}

function emptyModelForm(): ModelFormState {
  return {
    name: "",
    modelId: "",
    baseUrl: "",
    apiKey: "",
    contextWindow: "",
    maxOutputTokens: "",
    supportsVision: false,
    enabled: true,
    isDefault: false,
  };
}

export function ModelManager({ api, onClose, onAuthLoss, onModelsChanged }: ModelManagerProps) {
  const mountedRef = useRef(false);
  const listSeq = useRef(0);
  const modelDialog = useRef<HTMLDialogElement>(null);
  const modelDiscoverSeqRef = useRef(0);
  const [adminModels, setAdminModels] = useState<AdminModelInfo[]>([]);
  const [adminModelsLoading, setAdminModelsLoading] = useState(false);
  const [adminModelsError, setAdminModelsError] = useState<ErrorInfo | null>(null);
  const [adminModelNotice, setAdminModelNotice] = useState<string | null>(null);
  const [modelForm, setModelForm] = useState<ModelFormState>(emptyModelForm);
  const [editingModelId, setEditingModelId] = useState<string | null>(null);
  const [modelSaving, setModelSaving] = useState(false);
  const [modelDiscoverResult, setModelDiscoverResult] = useState<ModelDiscoverResult | null>(null);
  const [modelDiscoverLoading, setModelDiscoverLoading] = useState(false);
  const [modelDiscoverError, setModelDiscoverError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    const dialog = modelDialog.current;
    if (dialog && !dialog.open) {
      dialog.showModal();
      void loadAdminModels();
    }
    return () => {
      mountedRef.current = false;
    };
  }, []);

  async function handleError(error: unknown) {
    if (!mountedRef.current || isAbort(error)) return;
    if (error instanceof HttpError && error.needsLogin) await onAuthLoss();
    else setAdminModelsError(errorInfo(error));
  }

  async function loadAdminModels() {
    const seq = ++listSeq.current;
    setAdminModelsLoading(true);
    setAdminModelsError(null);
    try {
      const page = await api.listAdminModels();
      if (mountedRef.current && seq === listSeq.current) setAdminModels(page.models);
    } catch (error) {
      if (seq === listSeq.current) await handleError(error);
    } finally {
      if (mountedRef.current && seq === listSeq.current) setAdminModelsLoading(false);
    }
  }

  function resetModelDiscovery() {
    modelDiscoverSeqRef.current += 1;
    setModelDiscoverResult(null);
    setModelDiscoverError(null);
    setModelDiscoverLoading(false);
  }

  async function fetchModelList() {
    if (modelDiscoverLoading) return;
    const seq = modelDiscoverSeqRef.current + 1;
    modelDiscoverSeqRef.current = seq;
    setModelDiscoverLoading(true);
    setModelDiscoverResult(null);
    setModelDiscoverError(null);
    try {
      const result = await api.discoverModels({
        baseUrl: modelForm.baseUrl.trim(),
        apiKey: modelForm.apiKey.trim(),
        ...(editingModelId ? { id: editingModelId } : {}),
      });
      if (!mountedRef.current || seq !== modelDiscoverSeqRef.current) return;
      setModelDiscoverResult(result);
    } catch (error) {
      if (!mountedRef.current || seq !== modelDiscoverSeqRef.current) return;
      if (error instanceof HttpError && error.needsLogin) {
        await onAuthLoss();
        return;
      }
      setModelDiscoverError(
        error instanceof HttpError ? error.message || error.info.detail : describeNetworkError().detail,
      );
    } finally {
      if (mountedRef.current && seq === modelDiscoverSeqRef.current) setModelDiscoverLoading(false);
    }
  }

  function beginEditModel(model: AdminModelInfo) {
    setEditingModelId(model.id);
    setAdminModelNotice(null);
    resetModelDiscovery();
    setModelForm({
      name: model.name,
      modelId: model.modelId,
      baseUrl: "",
      apiKey: "",
      contextWindow: String(model.contextWindow),
      maxOutputTokens: String(model.maxOutputTokens),
      supportsVision: model.supportsVision,
      enabled: model.enabled,
      isDefault: model.isDefault,
    });
  }

  function optionalInteger(raw: string): number | undefined {
    const value = raw.trim();
    if (!value) return undefined;
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : Number.NaN;
  }

  async function submitModelForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (modelSaving) return;
    setAdminModelsError(null);
    setAdminModelNotice(null);
    const contextWindow = optionalInteger(modelForm.contextWindow);
    const maxOutputTokens = optionalInteger(modelForm.maxOutputTokens);
    if (Number.isNaN(contextWindow) || Number.isNaN(maxOutputTokens)) {
      setAdminModelsError({
        code: "invalid_request",
        kind: "invalid",
        title: "参数格式不正确",
        detail: "上下文与输出上限必须是整数。",
        action: null,
        retryable: false,
      });
      return;
    }
    setModelSaving(true);
    try {
      if (editingModelId) {
        await api.updateModel(editingModelId, {
          name: modelForm.name.trim() || undefined,
          modelId: modelForm.modelId.trim() || undefined,
          baseUrl: modelForm.baseUrl.trim() || undefined,
          apiKey: modelForm.apiKey.trim() || undefined,
          contextWindow,
          maxOutputTokens,
          supportsVision: modelForm.supportsVision,
          enabled: modelForm.enabled,
          ...(modelForm.isDefault ? { default: true } : {}),
        });
        setAdminModelNotice("模型已更新，后续对话立即生效。");
      } else {
        const modelId = modelForm.modelId.trim();
        if (!modelId || !modelForm.baseUrl.trim() || !modelForm.apiKey.trim()) {
          setAdminModelsError({
            code: "invalid_request",
            kind: "invalid",
            title: "缺少必填项",
            detail: "新增模型需要模型 ID、Base URL 与 API 密钥。",
            action: null,
            retryable: false,
          });
          return;
        }
        const registryId = uniqueRegistryModelId(
          modelId,
          adminModels.map((model) => model.id),
        );
        const input: ModelCreateInput = {
          id: registryId,
          provider: registryId.slice(0, 100),
          name: modelForm.name.trim() || undefined,
          modelId,
          baseUrl: modelForm.baseUrl.trim(),
          apiKey: modelForm.apiKey.trim(),
          contextWindow,
          maxOutputTokens,
          supportsVision: modelForm.supportsVision,
          enabled: modelForm.enabled,
          ...(modelForm.isDefault ? { default: true } : {}),
        };
        await api.createModel(input);
        setAdminModelNotice("模型已新增，可直接在建会话时选中。");
      }
      setEditingModelId(null);
      setModelForm(emptyModelForm());
      resetModelDiscovery();
      if (mountedRef.current) await loadAdminModels();
      await onModelsChanged();
    } catch (error) {
      await handleError(error);
    } finally {
      if (mountedRef.current) setModelSaving(false);
    }
  }

  async function changeModel(action: () => Promise<unknown>, notice: string) {
    setAdminModelsError(null);
    setAdminModelNotice(null);
    try {
      await action();
      if (mountedRef.current) {
        setAdminModelNotice(notice);
        await loadAdminModels();
      }
      await onModelsChanged();
    } catch (error) {
      await handleError(error);
    }
  }

  function toggleModel(model: AdminModelInfo) {
    return changeModel(
      () => api.updateModel(model.id, { enabled: !model.enabled }),
      model.enabled ? "模型已停用，新会话不可再选择。" : "模型已启用。",
    );
  }

  function setDefaultModel(model: AdminModelInfo) {
    return changeModel(() => api.updateModel(model.id, { default: true }), "已设为默认模型。");
  }

  function removeModel(model: AdminModelInfo) {
    if (!window.confirm(`确认删除模型「${model.name || model.id}」？`)) return;
    return changeModel(async () => {
      await api.deleteModel(model.id);
      if (editingModelId === model.id) {
        setEditingModelId(null);
        setModelForm(emptyModelForm());
        resetModelDiscovery();
      }
    }, "模型已删除。");
  }

  return (
    <dialog
      ref={modelDialog}
      className="model-manager"
      aria-label="模型管理"
      onClose={onClose}
    >
      <div className="model-manager-head">
        <h3>模型管理</h3>
        <div className="model-manager-head-actions">
          <button type="button" className="secondary small" onClick={() => void loadAdminModels()} disabled={adminModelsLoading}>
            {adminModelsLoading ? "刷新中…" : "刷新"}
          </button>
          <button
            type="button"
            className="secondary small"
            onClick={() => modelDialog.current?.close()}
          >
            关闭
          </button>
        </div>
      </div>
      <p className="muted small">
        密钥只保存在服务端，保存后仅显示“已配置”。停用或删除默认模型前需先指定新的默认模型。
      </p>
      {adminModelNotice ? (
        <div className="notice notice-success" role="status">
          <span>{adminModelNotice}</span>
        </div>
      ) : null}
      {adminModelsError ? <ErrorNotice info={adminModelsError} /> : null}

      <ul className="model-manager-list">
        {adminModels.map((model) => (
          <li key={model.id} className={`model-manager-item${model.enabled ? "" : " model-manager-item-disabled"}`}>
            <div className="model-manager-meta">
              <strong>{model.name || model.id}</strong>
              <span className="muted small">
                {model.id} · {model.provider}/{model.modelId} · 上下文 {model.contextWindow} · 输出 {model.maxOutputTokens}
              </span>
              <span className="model-badges">
                {model.isDefault ? <span className="model-badge">默认</span> : null}
                {model.enabled ? <span className="model-badge">已启用</span> : <span className="model-badge model-badge-off">已停用</span>}
                {model.supportsVision ? <span className="model-badge">支持图片</span> : null}
                <span className={`model-badge${model.hasApiKey ? "" : " model-badge-off"}`}>
                  {model.hasApiKey ? "已配置密钥" : "未配置密钥"}
                </span>
              </span>
            </div>
            <div className="model-manager-actions">
              <button type="button" className="secondary small" onClick={() => beginEditModel(model)}>
                编辑
              </button>
              {!model.isDefault ? (
                <button type="button" className="secondary small" onClick={() => void setDefaultModel(model)}>
                  设为默认
                </button>
              ) : null}
              <button type="button" className="secondary small" onClick={() => void toggleModel(model)}>
                {model.enabled ? "停用" : "启用"}
              </button>
              <button type="button" className="danger small" onClick={() => void removeModel(model)}>
                删除
              </button>
            </div>
          </li>
        ))}
        {!adminModelsLoading && adminModels.length === 0 ? (
          <li className="muted small">还没有模型，使用下方表单新增。</li>
        ) : null}
      </ul>

      <form className="model-form" onSubmit={(event) => void submitModelForm(event)}>
        <h4>{editingModelId ? `编辑模型 ${editingModelId}` : "新增模型"}</h4>
        <div className="model-form-grid">
          <label className="model-form-wide">
            <span className="muted small">Base URL</span>
            <input
              value={modelForm.baseUrl}
              onChange={(event) => {
                resetModelDiscovery();
                setModelForm((form) => ({ ...form, baseUrl: event.target.value }));
              }}
              placeholder={editingModelId ? "留空则不修改" : "https://llm.example.com/v1"}
            />
          </label>
          <label className="model-form-wide">
            <span className="muted small">API 密钥</span>
            <input
              type="password"
              autoComplete="new-password"
              value={modelForm.apiKey}
              onChange={(event) => {
                resetModelDiscovery();
                setModelForm((form) => ({ ...form, apiKey: event.target.value }));
              }}
              placeholder={editingModelId ? "留空则不修改" : "仅保存在服务端"}
            />
          </label>
          <div className="model-form-wide model-discover-field">
            <button
              type="button"
              className="secondary small model-discover-button"
              onClick={() => void fetchModelList()}
              disabled={modelDiscoverLoading}
              aria-label="从服务器获取模型列表"
            >
              {modelDiscoverLoading ? "获取中…" : "获取模型列表"}
            </button>
            {modelDiscoverResult ? (
              <select
                className="model-discover-select"
                aria-label="从服务器选择模型"
                value={
                  modelDiscoverResult.models.some((model) => model.id === modelForm.modelId)
                    ? modelForm.modelId
                    : ""
                }
                onChange={(event) => {
                  const selected = event.target.value;
                  if (!selected) return;
                  setModelForm((form) => ({ ...form, modelId: selected }));
                }}
              >
                <option value="">从服务器选择模型…</option>
                {modelDiscoverResult.models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.ownedBy ? `${model.id} · ${model.ownedBy}` : model.id}
                  </option>
                ))}
              </select>
            ) : null}
            {modelDiscoverResult && modelDiscoveryNotice(modelDiscoverResult) ? (
              <p className="muted small model-discover-notice">
                {modelDiscoveryNotice(modelDiscoverResult)}
              </p>
            ) : null}
            {modelDiscoverError ? (
              <p className="notice notice-transient small model-discover-notice" role="alert">
                获取失败：{modelDiscoverError}
              </p>
            ) : null}
          </div>
          <label className="model-form-wide">
            <span className="muted small">模型 ID</span>
            <input
              value={modelForm.modelId}
              onChange={(event) =>
                setModelForm((form) => ({ ...form, modelId: event.target.value }))
              }
              placeholder="选择上方模型或手动填写模型 ID"
              maxLength={200}
            />
          </label>
          <label className="model-form-wide">
            <span className="muted small">展示名称</span>
            <input
              value={modelForm.name}
              onChange={(event) => setModelForm((form) => ({ ...form, name: event.target.value }))}
              placeholder="例如 Chat Small"
              maxLength={200}
            />
          </label>
          <div className="model-form-wide model-token-field">
            <div className="model-token-head">
              <label className="muted small" htmlFor="model-context-window">
                上下文上限
              </label>
              <div className="model-token-presets" role="group" aria-label="上下文上限快捷值">
                {TOKEN_LIMIT_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className="model-token-preset"
                    onClick={() =>
                      setModelForm((form) => ({ ...form, contextWindow: preset.value }))
                    }
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
            <input
              id="model-context-window"
              inputMode="numeric"
              value={modelForm.contextWindow}
              onChange={(event) => setModelForm((form) => ({ ...form, contextWindow: event.target.value }))}
              placeholder="131072"
            />
          </div>
          <div className="model-form-wide model-token-field">
            <div className="model-token-head">
              <label className="muted small" htmlFor="model-max-output-tokens">
                输出上限
              </label>
              <div className="model-token-presets" role="group" aria-label="输出上限快捷值">
                {TOKEN_LIMIT_PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className="model-token-preset"
                    onClick={() =>
                      setModelForm((form) => ({ ...form, maxOutputTokens: preset.value }))
                    }
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>
            <input
              id="model-max-output-tokens"
              inputMode="numeric"
              value={modelForm.maxOutputTokens}
              onChange={(event) => setModelForm((form) => ({ ...form, maxOutputTokens: event.target.value }))}
              placeholder="4096"
            />
          </div>
        </div>
        <div className="model-form-checks">
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={modelForm.supportsVision}
              onChange={(event) => setModelForm((form) => ({ ...form, supportsVision: event.target.checked }))}
            />
            支持图片
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={modelForm.enabled}
              onChange={(event) => setModelForm((form) => ({ ...form, enabled: event.target.checked }))}
            />
            启用
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={modelForm.isDefault}
              onChange={(event) => setModelForm((form) => ({ ...form, isDefault: event.target.checked }))}
            />
            设为默认
          </label>
        </div>
        <div className="model-form-actions">
          <button type="submit" className="primary small" disabled={modelSaving}>
            {modelSaving ? "保存中…" : editingModelId ? "保存修改" : "新增模型"}
          </button>
          {editingModelId ? (
            <button
              type="button"
              className="secondary small"
              onClick={() => {
                setEditingModelId(null);
                setModelForm(emptyModelForm());
                resetModelDiscovery();
              }}
            >
              取消编辑
            </button>
          ) : null}
        </div>
      </form>
    </dialog>
  );
}
