'use strict';
// 超级管理员（owner）身份判定：只有 owner.json 登记的账号，或本机「完全没带 token」的直连才算。
// 访问密码是家庭公用钥匙，只算普通管理员（见 isAdminReq），不再拥有 owner 专属权限。

function ownerDecision({ token, meId, localNoToken, ownerUid }) {
  if (!meId) return !token && !!localNoToken;
  return !!ownerUid && String(meId) === String(ownerUid);
}

module.exports = { ownerDecision };