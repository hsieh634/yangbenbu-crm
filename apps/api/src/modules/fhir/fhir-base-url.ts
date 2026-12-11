import { env } from '../../config/env';

/** FHIR API 的對外網址（Bundle 的 fullUrl、Bulk Data 的檔案網址） */
export const fhirBaseUrl = () => `${env().PUBLIC_APP_URL.replace(/\/$/, '')}/api/v1/fhir`;
