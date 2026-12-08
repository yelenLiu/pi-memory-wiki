export function safeText(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/-----BEGIN [^-\n]+PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]+PRIVATE KEY-----|$)/gi, "[redacted private key]")
    .replace(/<(?:file|attachment|image)\b[^>]*>[\s\S]*?(?:<\/(?:file|attachment|image)>|$)/gi, "[attachment omitted]")
    .replace(/(?:data:[\w/+.-]+;base64,[\w+/=]+|[A-Za-z0-9+/]{160,}={0,2})/gi, "[encoded data omitted]")
    .replace(/\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]{8,}|xox[baprs]-[\w-]{8,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "[redacted credential]")
    .replace(/(\b(?:bearer|basic)\s+)[\w./+~=-]{8,}/gi, "$1[redacted]")
    .replace(/((?:password|passwd|(?:[a-z\d_-]*[_-])?(?:token|key|secret)|authorization|cookie|credential|密码|密钥|凭证)\s*["']?\s*[:=]\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi, "$1[redacted]")
    .replace(/(\w+:\/\/)[^\s/@]+:[^\s/@]+@/g, "$1[redacted]@")
    .trim();
}
