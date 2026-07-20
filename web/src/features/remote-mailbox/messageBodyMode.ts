export type RemoteMessageBodyMode = 'html' | 'text' | 'empty';

/** Prefer the project's safe HTML frame when available; otherwise plain text. */
export function resolveRemoteMessageBodyMode(message: {
  html_content?: string;
  text_content?: string;
}): RemoteMessageBodyMode {
  if (message.html_content?.trim()) return 'html';
  if (message.text_content?.trim()) return 'text';
  return 'empty';
}

/** Live provider payload uses body_html / body_text; preview is last-resort text. */
export function resolveLiveMessageBodyMode(message: {
  body_html?: string;
  body_text?: string;
  preview?: string;
}): RemoteMessageBodyMode {
  if (message.body_html?.trim()) return 'html';
  if (message.body_text?.trim()) return 'text';
  if (message.preview?.trim()) return 'text';
  return 'empty';
}
