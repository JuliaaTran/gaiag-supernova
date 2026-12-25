-- Xuất CSV trước và sau ca bị từ chối. Kỳ vọng file giống hệt và balanced=true.
SELECT c.code AS class_code,coalesce(u.username,g.code) AS owner,w.id AS wallet_id,
       w.opening_balance,w.balance,
       coalesce(array_agg(l.id ORDER BY l.id) FILTER (WHERE l.id IS NOT NULL),'{}'::uuid[]) AS ledger_ids,
       count(l.id) AS ledger_count,coalesce(sum(l.delta),0) AS total_delta,
       w.balance=w.opening_balance+coalesce(sum(l.delta),0) AS balanced,
       count(o.id) AS ownership_count
FROM xh_poc.wallets w JOIN xh_poc.classes c ON c.id=w.class_id
LEFT JOIN xh_poc.users u ON u.id=w.owner_user_id
LEFT JOIN xh_poc.groups g ON g.id=w.owner_group_id
LEFT JOIN xh_poc.ledger l ON l.wallet_id=w.id
LEFT JOIN xh_poc.ownership o ON o.ledger_id=l.id
GROUP BY c.code,u.username,g.code,w.id ORDER BY w.id;
