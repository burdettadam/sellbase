import { describe, expect, it } from 'vitest';
import {
  renderBookingNotice,
  renderOrderConfirmation,
  type EmailBooking,
  type OrderConfirmationProps,
  type RenderedEmail,
} from '../src/index.js';

// Independent expected copy and exact synthetic URLs. Do not normalize the text
// before asserting URL boundaries: that would hide the adjacent-link defect.
const MEETING = 'https://example.invalid/synthetic-meeting?case=booking&proof=only';
const CALENDAR = 'https://example.invalid/synthetic-calendar?case=booking&proof=only';
const expected = {
  en: {
    join: 'Join the meeting',
    calendar: 'Add to Google Calendar',
    confirmation: 'Order #710001 confirmed',
    reminder:
      'Reminder: Synthetic appointment <safe> & care, Synthetic store-local appointment, 09:00',
    rescheduled: 'Your Synthetic appointment <safe> & care appointment was rescheduled',
    cancelled: 'Your Synthetic appointment <safe> & care appointment was cancelled',
  },
  es: {
    join: 'Entrar a la reunión',
    calendar: 'Agregar a Google Calendar',
    confirmation: 'Pedido #710002 confirmado',
    reminder:
      'Recordatorio: Synthetic appointment <safe> & care, Synthetic store-local appointment, 09:00',
    rescheduled: 'Tu cita de Synthetic appointment <safe> & care cambió de horario',
    cancelled: 'Tu cita de Synthetic appointment <safe> & care fue cancelada',
  },
} as const;

const brand = {
  store_name: 'Synthetic QA Store',
  logo_url: null,
  brand_color: '#124678',
  contact_email: null,
};

const appointment = (meeting: boolean): EmailBooking => ({
  title: 'Synthetic appointment <safe> & care',
  when: 'Synthetic store-local appointment, 09:00',
  resource_name: null,
  meeting_url: meeting ? MEETING : null,
  calendar_url: CALENDAR,
});

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const href = (url: string) => `href="${url.replace(/&/g, '&amp;')}"`;

function assertLinks(
  email: RenderedEmail,
  locale: keyof typeof expected,
  meeting: boolean,
  subject: string,
) {
  const copy = expected[locale];
  const urls = email.text.match(/https?:\/\/[^\s<>]+/gu) ?? [];

  expect(email.subject).toBe(subject);
  expect(urls).toEqual(meeting ? [MEETING, CALENDAR] : [CALENDAR]);
  expect(email.text).toContain(`${copy.calendar} ${CALENDAR}`);
  expect(email.html.split(href(CALENDAR)).length - 1).toBe(1);
  expect(email.html).toContain('Synthetic appointment &lt;safe&gt; &amp; care');
  expect(email.html).not.toContain('<safe>');
  expect(email.text).toContain('Synthetic appointment <safe> & care');

  if (meeting) {
    // An exact URL token and real whitespace are both required. A substring
    // check alone accepts the historical broken URL ending in "onlyAdd".
    expect(email.text).toContain(`${copy.join} ${MEETING}`);
    expect(email.text).toMatch(
      new RegExp(
        `${escapeRegExp(MEETING)}[ \\t\\r\\n]+${escapeRegExp(copy.calendar)}[ \\t\\r\\n]+${escapeRegExp(CALENDAR)}(?=[ \\t\\r\\n]|$)`,
        'u',
      ),
    );
    expect(email.text).not.toContain(`${MEETING}${copy.calendar}`);
    expect(email.html.split(href(MEETING)).length - 1).toBe(1);
  } else {
    expect(email.text).not.toContain(MEETING);
    expect(email.text).not.toContain(copy.join);
    expect(email.html).not.toContain(href(MEETING));
    expect(email.html).not.toContain(copy.join);
  }
}

for (const locale of ['en', 'es'] as const) {
  describe(`booking link separation (${locale})`, () => {
    for (const meeting of [true, false]) {
      it(`keeps exact confirmation URLs with meeting=${meeting}`, async () => {
        const props: OrderConfirmationProps = {
          brand,
          locale,
          order: {
            number: locale === 'en' ? 710001 : 710002,
            currency: 'USD',
            subtotal_amount: 1000,
            discount_amount: 0,
            shipping_amount: 0,
            tax_amount: 0,
            tax_mode: 'exclusive',
            total_amount: 1000,
            items: [
              { title: 'Synthetic booking', variant_title: null, quantity: 1, total_amount: 1000 },
            ],
            requires_shipping: false,
          },
          downloads: [],
          bookings: [appointment(meeting)],
        };
        assertLinks(
          await renderOrderConfirmation(props),
          locale,
          meeting,
          expected[locale].confirmation,
        );
      });

      it(`keeps exact reminder URLs with meeting=${meeting}`, async () => {
        const email = await renderBookingNotice({
          brand,
          locale,
          booking: appointment(meeting),
          kind: 'reminder',
        });
        assertLinks(email, locale, meeting, expected[locale].reminder);
      });
    }

    it('separates both links for rescheduled appointments', async () => {
      const email = await renderBookingNotice({
        brand,
        locale,
        booking: appointment(true),
        kind: 'rescheduled',
      });
      assertLinks(email, locale, true, expected[locale].rescheduled);
    });

    it('continues suppressing the supplied meeting URL after cancellation', async () => {
      const email = await renderBookingNotice({
        brand,
        locale,
        booking: appointment(true),
        kind: 'cancelled',
        refunded_amount: 0,
        currency: 'USD',
      });
      assertLinks(email, locale, false, expected[locale].cancelled);
    });
  });
}
