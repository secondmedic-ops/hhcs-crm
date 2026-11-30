# Hinduja WhatsApp templates for AuthKey.io

CareDesk sends WhatsApp through AuthKey with approved templates only (no free text). For each template below:

1. In console.authkey.io open **WhatsApp > WhatsApp Template > Create New Template** on number 919082078172.
2. Category **Utility**, language **English**, body exactly as in "AuthKey body" (the numbered variables `{{1}}`, `{{2}}` ... must stay in this order: CareDesk fills them in this order).
3. Example values are needed by Meta for approval; use the ones given.
4. After Meta approves it, copy its **WID** into CareDesk: **Settings > Templates & scripts**, the template's **Provider template name**.

Meta rejects a body that starts or ends with a variable, so the bodies below end with a full stop or text after the last variable. The fixed text may be reworded; the number and order of variables may not.

## Reply template (typed replies, create this first)

Agents type normal replies in WhatsApp chats; AuthKey has no free-text API, so CareDesk sends each typed reply as the
one value of this template. Put its WID in **Settings > Telephony > AuthKey reply template WID** (not in Templates & scripts).
Line breaks in a reply are sent as " | " (Meta does not allow line breaks inside a value); at most 1,024 characters.

```
Message from Hinduja Home Care:
{{1}}
For help call 08049368621.
```

Variable: 1 the typed reply (Hi Pritesh, how can I help you?)

## T-01 Enquiry acknowledgement

AuthKey body:

```
Namaste {{1}}, thank you for contacting {{2}}.
Your enquiry is registered under Case ID *{{3}}*.
Our care desk will share the rate-card estimate shortly.
For urgent assistance call {{4}}.
```

Variables: 1 caller name (Meera Joshi), 2 brand (Hinduja Home Care), 3 case number (HHC-261030-00001), 4 support number (08049368621)

## T-02 Address & prescription request

```
Namaste {{1}}, regarding Case *{{2}}* ({{3}}):
Please reply to this WhatsApp message with:
1. Complete address with landmark and pincode
2. Preferred visit date and time slot
3. Photo of doctor's prescription (if applicable)
{{4}} · {{5}}. Thank you.
```

Variables: 1 patient name, 2 case number, 3 services (ECG at Home), 4 brand, 5 support number

## T-03 Quote

```
Dear {{1}}, thank you for choosing {{2}}.
Reference: {{3}}
Services: {{4}}
Amount: ₹{{5}}  Discount: ₹{{6}}
Total payable: ₹{{7}}
Reply YES to confirm a slot. For help call {{8}}.
```

Variables: 1 caller name, 2 brand, 3 case number, 4 services, 5 amount (3700.00), 6 discount (740.00), 7 total (2960.00), 8 support number

## T-04 Booking confirmation

```
Your home visit is confirmed for {{1}}. Reference {{2}}. Our technician will share an ETA before arrival. Team {{3}}.
```

Variables: 1 slot (31 Oct, 10:00-12:00), 2 case number, 3 brand

## T-06 Delay notice

```
We are sorry, your visit for {{1}} is running late. Our investigator will call you with the revised time. Team {{2}}.
```

Variables: 1 case number, 2 brand

## T-07 Report ready

```
Your report for {{1}} is ready. It will be shared on this number securely. Team {{2}}.
```

Variables: 1 case number, 2 brand

## T-09 Nurse Assessment Appointment Confirmation

```
Namaste {{1}}, your Hinduja-Certified Nurse Home Assessment has been scheduled for *{{2}}* under Case Ref: *{{3}}*.
Assigned Nurse: {{4}}.
Our nurse will evaluate equipment space, oxygen readiness, and finalize your home care plan. For assistance call {{5}}.
```

Variables: 1 caller name, 2 slot, 3 case number, 4 nurse name, 5 support number

## T-10 Final Bill & Payment Receipt

```
Dear {{1}}, thank you for choosing Hinduja Home Care.
Case Ref: *{{2}}*
Services Delivered: {{3}}
Total Billed: ₹{{4}} | Amount Paid: ₹{{5}} | Balance: ₹{{6}}
Receipt No: {{7}}
Payment Status: *{{8}}*. Your formal tax invoice is attached. For billing support, reply to this message.
```

Variables: 1 caller name, 2 case number, 3 services, 4 total, 5 amount paid, 6 balance, 7 receipt number, 8 payment status (Paid)

## T-11 Post-Service Patient Follow-up & Recovery Check

```
Namaste {{1}}, we hope {{2}} is recovering well following your recent Hinduja Home Care service (Case Ref: *{{3}}*).
Our Care investigator will connect with you today to check on patient vitals and recovery. If you need any assistance, doctor OPD follow-up, or investigations, please call {{4}} or reply to this message.
```

Variables: 1 caller name, 2 patient name, 3 case number, 4 support number
