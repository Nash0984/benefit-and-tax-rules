// Every error answer carries docs_url: a link to the paragraph of http-api/error-codes.md that explains its code.
// http-api/http-api.test.js checks that every code the services can send has a heading there.

export const ERROR_CODES_PAGE = 'https://github.com/Nash0984/benefit-and-tax-rules/blob/main/http-api/error-codes.md';

export const errorDocsUrl = (code) => `${ERROR_CODES_PAGE}#${code}`;
