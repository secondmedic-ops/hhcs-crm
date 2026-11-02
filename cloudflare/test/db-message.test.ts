import { test, expect } from 'vitest';
import { dbMessage } from '../src/services/data';
import { toResponse } from '../src/api/http';

test('dbMessage maps 23514 and 23502 to 400 Invalid value', () => {
  const checkErr = dbMessage({ code: '23514', message: 'violates check constraint "patients_gender_check"' });
  expect(checkErr?.status).toBe(400);
  expect(checkErr?.message).toBe('Invalid value: violates check constraint "patients_gender_check"');

  const notNullErr = dbMessage({ code: '23502', message: 'null value in column "full_name"' });
  expect(notNullErr?.status).toBe(400);
  expect(notNullErr?.message).toBe('Invalid value: null value in column "full_name"');

  const fkErr = dbMessage({ code: '23503', message: 'violates foreign key constraint' });
  expect(fkErr?.status).toBe(409);
  expect(fkErr?.message).toBe('Record conflicts with existing data.');
});

test('toResponse maps 23514 and 23502 to 400 Invalid value', async () => {
  const checkRes = toResponse({ code: '23514', message: 'violates check constraint "patients_gender_check"' });
  expect(checkRes.status).toBe(400);
  const checkBody = await checkRes.json() as { message: string; status: number };
  expect(checkBody.status).toBe(400);
  expect(checkBody.message).toBe('Invalid value: violates check constraint "patients_gender_check"');

  const notNullRes = toResponse({ code: '23502', message: 'null value in column "full_name"' });
  expect(notNullRes.status).toBe(400);
  const notNullBody = await notNullRes.json() as { message: string; status: number };
  expect(notNullBody.status).toBe(400);
  expect(notNullBody.message).toBe('Invalid value: null value in column "full_name"');

  const fkRes = toResponse({ code: '23503', message: 'violates foreign key constraint' });
  expect(fkRes.status).toBe(409);
  const fkBody = await fkRes.json() as { message: string; status: number };
  expect(fkBody.status).toBe(409);
  expect(fkBody.message).toBe('Record conflicts with existing data');
});
