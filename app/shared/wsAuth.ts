export const WS_PROTOCOL = 'ai-orchestrator';
export const WS_TOKEN_PROTOCOL_PREFIX = 'ai-orchestrator.token.';

export function webSocketProtocols(token: string): string[] {
  return [WS_PROTOCOL, `${WS_TOKEN_PROTOCOL_PREFIX}${token}`];
}
