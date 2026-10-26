-- Call entries on the patient timeline were saved with a garbled separator ("Outbound call completed Â· answered in 12 s")
-- since 172c531 (26 Oct 2026); the Worker now writes "·". Repair the rows already saved.
update interactions set summary = replace(summary, 'Â·', '·') where channel = 'phone' and summary like '%Â·%';
