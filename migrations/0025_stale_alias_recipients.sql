-- Setting a forwarding address on the dashboard (or in a SimpleLogin app) used to leave the recipients
-- an addy.io app had attached to the alias, and those come first when mail is forwarded: the dashboard
-- showed the new address while mail still went to the old one. Where an alias has an address that is not
-- the first of its recipients, that address is the one the owner chose last, so it counts.
DELETE FROM alias_recipients
WHERE alias_address IN (
	SELECT a.address FROM aliases a
	WHERE a.destination IS NOT NULL AND a.destination != ''
		AND lower(a.destination) != (SELECT lower(r.recipient_email) FROM alias_recipients r WHERE r.alias_address = a.address ORDER BY r.position LIMIT 1)
);
