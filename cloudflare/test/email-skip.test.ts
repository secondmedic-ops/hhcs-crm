import { expect, test } from 'vitest';
import { isSkippedSender } from '../src/services/email-skip';

test('insurer and company-domain senders are skipped, patients and other senders are not', () => {
  expect(isSkippedSender('alerts@sbigeneral.in')).toBe(true);
  expect(isSkippedSender('Ops@SecondMedic.com')).toBe(true);
  expect(isSkippedSender('claims@mail.sbigeneral.in')).toBe(true);
  expect(isSkippedSender('patient@gmail.com')).toBe(false);
  expect(isSkippedSender('lead@justdial.com')).toBe(false);
  expect(isSkippedSender('x@notsecondmedic.com')).toBe(false);
  expect(isSkippedSender('')).toBe(false);
  expect(isSkippedSender(undefined)).toBe(false);
});
