export const AUTO_REFRESH_COOLDOWN_MS = 30_000;
export const AUTO_RECOVERY_MAX_ATTEMPTS = 2;
export const AUTO_RECOVERY_RETRY_DELAY_MS = 1_500;
export const LOGIN_PORTAL_URL = "https://xdspoc.xidian.edu.cn/";

export function buildFailureActions({ reason = "", onRetry = null, onNext = null, retryLabel = "" } = {}) {
  const actions = [];
  if (reason === "login") {
    actions.push({ type: "link", label: "前往西电智课登录 ↗", href: LOGIN_PORTAL_URL });
  }
  if (typeof onRetry === "function") {
    const defaultLabel = reason === "login" ? "更新视频源" : "重试当前节";
    actions.push({
      type: "button",
      role: "retry",
      label: retryLabel || defaultLabel,
      onClick: onRetry
    });
  }
  if (typeof onNext === "function") {
    actions.push({
      type: "button",
      role: "next",
      label: "跳到下一节",
      onClick: onNext
    });
  }
  return actions;
}

export function refreshFailureActions(reason, onRetry, { onNext = null, retryLabel = "" } = {}) {
  if (reason === "login") return buildFailureActions({ reason, onRetry, onNext, retryLabel });
  if (reason === "network") return buildFailureActions({ reason, onRetry, onNext, retryLabel: retryLabel || "重试更新视频源" });
  return buildFailureActions({ reason, onRetry, onNext, retryLabel });
}

export function decideMediaRecovery({
  detail,
  currentLiveId,
  autoRefreshing = false,
  retryScheduled = false,
  fetchingLesson = false,
  switchingLesson = false,
  autoRefreshFailedFor = "",
  recoveryAttempts = 0,
  lastAutoRefreshSuccessAt = 0,
  now = Date.now(),
  maxAttempts = AUTO_RECOVERY_MAX_ATTEMPTS,
  retryDelayMs = AUTO_RECOVERY_RETRY_DELAY_MS
}) {
  const isRecoverable = detail?.kind === "media" || (detail?.kind === "play" && detail?.recoverable);
  if (!isRecoverable || !currentLiveId) return { action: "fail" };
  if (autoRefreshing || retryScheduled || fetchingLesson || switchingLesson) return { action: "ignore" };
  if (autoRefreshFailedFor === currentLiveId) return { action: "fail" };
  const cooldownElapsed = lastAutoRefreshSuccessAt > 0
    ? (now - lastAutoRefreshSuccessAt) >= AUTO_REFRESH_COOLDOWN_MS
    : true;
  if (recoveryAttempts === 0) {
    if (!cooldownElapsed) return { action: "fail" };
    return { action: "recover", delayMs: 0, attempt: 1 };
  }
  if (lastAutoRefreshSuccessAt > 0 && cooldownElapsed) {
    return { action: "recover", delayMs: 0, attempt: 1 };
  }
  if (recoveryAttempts < maxAttempts) {
    return { action: "recover", delayMs: retryDelayMs, attempt: recoveryAttempts + 1 };
  }
  return { action: "fail" };
}

export function canTriggerAutoRefresh(options) {
  return decideMediaRecovery(options).action === "recover";
}

export function renderMessageBar(bar, textNode, actionsBox, text = "", { actions = [] } = {}) {
  const doc = bar.ownerDocument;
  textNode.textContent = text;
  actionsBox.replaceChildren();
  for (const action of actions) {
    if (action.type === "link") {
      const link = doc.createElement("a");
      link.className = "message-link";
      link.href = action.href;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = action.label;
      actionsBox.append(link);
    } else if (action.type === "button") {
      const button = doc.createElement("button");
      button.type = "button";
      button.className = action.role === "next" ? "message-next" : "message-retry";
      button.textContent = action.label;
      button.addEventListener("click", action.onClick);
      actionsBox.append(button);
    }
  }
  actionsBox.hidden = actions.length === 0;
  bar.hidden = !text;
}
