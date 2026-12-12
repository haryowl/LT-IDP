import { describe, expect, it } from 'vitest';
import {
  extractSparingHttpStatus,
  isSparingAlreadyAcceptedResponse,
  isSparingNormalQuietResponse,
} from './sparingResponsePolicy';

describe('isSparingAlreadyAcceptedResponse', () => {
  it('detects KLHK Indonesian duplicate / already-sent messages', () => {
    expect(
      isSparingAlreadyAcceptedResponse(
        'Seluruh data yang dikirim gagal disimpan dikarenakan terdapat duplikasi data atau data sudah terkirim.'
      )
    ).toBe(true);
    expect(isSparingAlreadyAcceptedResponse('Data sudah terkirim sebelumnya')).toBe(true);
  });

  it('detects English duplicate phrasing', () => {
    expect(isSparingAlreadyAcceptedResponse('Duplicate data')).toBe(true);
    expect(isSparingAlreadyAcceptedResponse('Record already sent')).toBe(true);
  });

  it('does not treat other failures as accepted', () => {
    expect(isSparingAlreadyAcceptedResponse('Unauthorized')).toBe(false);
    expect(isSparingAlreadyAcceptedResponse('Invalid token')).toBe(false);
    expect(isSparingAlreadyAcceptedResponse(null)).toBe(false);
    expect(isSparingAlreadyAcceptedResponse('')).toBe(false);
  });
});

describe('isSparingNormalQuietResponse', () => {
  it('quiets the nested KLHK success payload the user treats as normal', () => {
    expect(
      isSparingNormalQuietResponse('{"status":true,"desc":"{\\"status\\":true,\\"desc\\":null,\\"data\\":null}"}')
    ).toBe(true);
  });

  it('quiets simple status:true success', () => {
    expect(isSparingNormalQuietResponse('{"status":true,"desc":null}')).toBe(true);
    expect(isSparingNormalQuietResponse('{"status":true}')).toBe(true);
  });

  it('quiets duplicate / already-sent text', () => {
    expect(
      isSparingNormalQuietResponse(
        'Seluruh data yang dikirim gagal disimpan dikarenakan terdapat duplikasi data atau data sudah terkirim.'
      )
    ).toBe(true);
    expect(
      isSparingNormalQuietResponse(
        JSON.stringify({
          status: false,
          desc: 'Seluruh data yang dikirim gagal disimpan dikarenakan terdapat duplikasi data atau data sudah terkirim.',
        })
      )
    ).toBe(true);
  });

  it('does not quiet unexpected SPARING / KLHK failures', () => {
    expect(isSparingNormalQuietResponse('{"status":false,"desc":"Unauthorized"}')).toBe(false);
    expect(isSparingNormalQuietResponse('{"status":false,"desc":"Token tidak valid"}')).toBe(false);
    expect(isSparingNormalQuietResponse('fetch failed')).toBe(false);
    expect(isSparingNormalQuietResponse('ECONNREFUSED')).toBe(false);
    expect(isSparingNormalQuietResponse(null)).toBe(false);
    expect(isSparingNormalQuietResponse('')).toBe(false);
  });

  it('does not quiet non-2xx HTTP even if body has status:true', () => {
    expect(
      isSparingNormalQuietResponse('{"status":true,"desc":null,"httpStatus":500}')
    ).toBe(false);
    expect(
      isSparingNormalQuietResponse('{"status":false,"desc":"Gateway error","httpStatus":502}')
    ).toBe(false);
  });

  it('still quiets duplicate acceptance on HTTP 400', () => {
    expect(
      isSparingNormalQuietResponse(
        JSON.stringify({
          status: false,
          httpStatus: 400,
          desc: 'Seluruh data yang dikirim gagal disimpan dikarenakan terdapat duplikasi data atau data sudah terkirim.',
        })
      )
    ).toBe(true);
  });
});

describe('extractSparingHttpStatus', () => {
  it('reads httpStatus from JSON logs', () => {
    expect(extractSparingHttpStatus('{"status":true,"httpStatus":200}')).toBe(200);
    expect(extractSparingHttpStatus('{"httpStatus":502}')).toBe(502);
  });

  it('parses HTTP code from error text', () => {
    expect(extractSparingHttpStatus('Send failed: HTTP 500: Internal Server Error')).toBe(500);
    expect(extractSparingHttpStatus('HTTP 401: Unauthorized')).toBe(401);
  });

  it('returns null when unknown', () => {
    expect(extractSparingHttpStatus('{"status":true}')).toBeNull();
    expect(extractSparingHttpStatus(null)).toBeNull();
  });
});
