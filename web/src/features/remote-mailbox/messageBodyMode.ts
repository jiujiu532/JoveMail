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
