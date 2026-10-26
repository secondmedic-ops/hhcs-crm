-- HHCS desk: the seeded +91 22 0000 0000 was a placeholder; the live desk line is 08049368621.
-- Shown in the field app (My visits), and filled into {{support_number}} in SMS / WhatsApp / scripts.
-- Only replaces the placeholder, so a number already changed in Settings is kept.
update workspaces
   set support_number = '08049368621'
 where code = 'HHC'
   and (support_number is null or support_number = '+91 22 0000 0000');
