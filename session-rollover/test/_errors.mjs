// Real gateway error shapes as delivered to message_end, before kun-retry tags.
export const PROVIDER = "jcpx-tmp";
export const ROUND = 'jcpx-tmp API error (400): {"code":"invalid_request_error","message":"当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）","type":"invalid_request_error"}';
export const CALL = 'jcpx-tmp API error (400): {"code":"invalid_request_error","message":"本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）","type":"invalid_request_error"}';
export const CONTEXT = 'jcpx-tmp API error (400): {"code":"invalid_request_error","message":"当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）","type":"invalid_request_error"}';
export const EN_CALL_MESSAGE = 'This session has reached its limit of 100 API calls. Start a new session to continue. Previously approved records are unaffected.';
export const EN_CALL = `pirten API error (400): {"code":"invalid_request_error","message":${JSON.stringify(EN_CALL_MESSAGE)},"type":"invalid_request_error"}`;
export const EN_CONTEXT_MESSAGE = 'This session is approaching the context limit of 250K. Start a new session to continue. Completed turns will still count toward your pass rate.';
export const EN_CONTEXT = `pirten API error (400): {"code":"invalid_request_error","message":${JSON.stringify(EN_CONTEXT_MESSAGE)},"type":"invalid_request_error"}`;
export const EN_ROUND_TURNS_MESSAGE = 'This session has reached its limit of 100 turns. Start a new session to continue. Completed turns are unaffected.';
export const EN_ROUND_TURNS = `pirten API error (400): {"code":"invalid_request_error","message":${JSON.stringify(EN_ROUND_TURNS_MESSAGE)},"type":"invalid_request_error"}`;
export const SESSION_STOPPED_MESSAGE = 'This session was stopped because it may contain a key, token or sign-in credential. Remove that material and start a new session. Your account is unaffected.';
export const SESSION_STOPPED = `pirten API error (400): {"code":"invalid_request_error","message":${JSON.stringify(SESSION_STOPPED_MESSAGE)},"type":"invalid_request_error"}`;
export const CREDENTIAL_MESSAGE = 'This request was blocked before forwarding because it may contain a real API key, private key or other credential. Remove or redact it and try again, or start a new session.';
export const CREDENTIAL = `pirten API error (400): {"code":"invalid_request_error","message":${JSON.stringify(CREDENTIAL_MESSAGE)},"type":"invalid_request_error"}`;
export const CREDENTIAL_ZH = 'jcpx-tmp API error (400): {"code":"invalid_request_error","message":"检测到请求包含疑似真实密钥/私钥/凭据，已拦截未转发，请移除或脱敏后重试或新开会话","type":"invalid_request_error"}';
export const AUTH_HEADER_MESSAGE = 'This request includes authentication header code (such as Authorization: Bearer ...). For privacy and compliance, such code cannot be forwarded. Exclude the file or snippet, or start a new session. Your quota and pass rate are unaffected.';
export const AUTH_HEADER = `pirten API error (400): ${JSON.stringify({ code: 'invalid_request_error', message: AUTH_HEADER_MESSAGE, type: 'invalid_request_error' })}`;
