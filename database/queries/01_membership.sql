-- B-02. Tài khoản nào thuộc lớp, nhóm nào và có quyền chi không?
SELECT u.username,u.id AS actor_id,c.code AS class_code,c.id AS class_id,
       cm.role,g.code AS group_code,g.id AS group_id,coalesce(gm.can_spend,false) AS can_spend
FROM xh_poc.users u
JOIN xh_poc.class_memberships cm ON cm.user_id=u.id
JOIN xh_poc.classes c ON c.id=cm.class_id
LEFT JOIN xh_poc.group_memberships gm ON gm.user_id=u.id AND gm.class_id=c.id
LEFT JOIN xh_poc.groups g ON g.id=gm.group_id AND g.class_id=c.id
WHERE c.code IN ('class-a','class-b')
ORDER BY c.code,u.username,g.code;
