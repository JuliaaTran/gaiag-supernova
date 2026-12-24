-- B-02. Kiểm tài nguyên có thật và xác định lớp của nhiệm vụ.
SELECT t.code AS task_code,t.id AS task_instance_id,c.code AS class_code,t.class_id,
       a.recipient_id,u.username AS recipient,cm.role,w.id AS wallet_id,t.reward_points
FROM xh_poc.task_instances t
JOIN xh_poc.classes c ON c.id=t.class_id
JOIN xh_poc.task_assignments a ON a.task_instance_id=t.id AND a.class_id=t.class_id
JOIN xh_poc.users u ON u.id=a.recipient_id
JOIN xh_poc.class_memberships cm ON cm.user_id=u.id AND cm.class_id=t.class_id
JOIN xh_poc.wallets w ON w.class_id=t.class_id AND w.owner_user_id=a.recipient_id
ORDER BY c.code,t.code,u.username;
