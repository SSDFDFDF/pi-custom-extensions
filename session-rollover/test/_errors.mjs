// Real gateway error shapes as delivered to message_end, before kun-retry tags.
export const PROVIDER = "jcpx-tmp";
export const ROUND = 'jcpx-tmp API error (400): {"code":"invalid_request_error","message":"当前会话已达 100 轮上限，请新开会话继续（前面已完成对话不受影响）","type":"invalid_request_error"}';
export const CALL = 'jcpx-tmp API error (400): {"code":"invalid_request_error","message":"本会话累计调用已达 100 次上限，请新开会话继续（前面已合格记录不受影响）","type":"invalid_request_error"}';
export const CONTEXT = 'jcpx-tmp API error (400): {"code":"invalid_request_error","message":"当前会话上下文已接近 250K 上限，请直接新开一个会话继续（此前已完成的轮次会自动保留计入通过率）","type":"invalid_request_error"}';
export const EN_CALL_MESSAGE = 'This session has reached its limit of 100 API calls. Start a new session to continue. Previously approved records are unaffected.';
export const EN_CALL = `pirten API error (400): {"code":"invalid_request_error","message":${JSON.stringify(EN_CALL_MESSAGE)},"type":"invalid_request_error"}`;
