import { describe, expect, it } from 'vitest';
import {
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
});
