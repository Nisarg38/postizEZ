// Replaces libraries/nestjs-libraries/src/dtos/webhooks/ssrf.safe.dispatcher.ts.
// Upstream pins DNS through an undici Agent; Workers' fetch cannot take a
// dispatcher and cannot reach private networks anyway, so plain fetch is used.
import axios, { AxiosInstance } from 'axios';
export const ssrfSafeDispatcher = undefined;
export function getSsrfSafeDispatcher(): undefined {
  return undefined;
}
let instance: AxiosInstance | undefined;
export function getSsrfSafeAxios(): AxiosInstance {
  return (instance ??= axios.create({ adapter: 'fetch' }));
}
