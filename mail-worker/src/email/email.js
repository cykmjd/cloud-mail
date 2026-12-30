import { errorDetails } from '../error/error-details';
import PostalMime from 'postal-mime';
import emailService from '../service/email-service';
import accountService from '../service/account-service';
import settingService from '../service/setting-service';
import { emailConst, isDel, settingConst } from '../const/entity-const';
import emailUtils from '../utils/email-utils';
import roleService from '../service/role-service';
import userService from '../service/user-service';
import telegramService from '../service/telegram-service';
import aiService from '../service/ai-service';
import webhookService from '../service/webhook-service';
import { notifyMailWs } from '../websocket/notify';

export async function email(message, env, ctx) {

	try {

		const {
			receive,
			tgChatId,
			tgBotStatus,
			forwardStatus,
			forwardEmail,
			webhookStatus,
			webhookUrl,
			webhookRetry,
			webhookSecret,
			ruleEmail,
			ruleType,
			r2Domain,
			noRecipient,
			blackSubject,
			blackContent,
			blackFrom,
			aiCode,
			aiCodeFilter
		} = await settingService.query({ env });

		if (receive === settingConst.receive.CLOSE) {
			message.setReject('Service suspended');
			return;
		}

		const reader = message.raw.getReader();
		let content = '';

		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			content += new TextDecoder().decode(value);
		}

		const email = await PostalMime.parse(content);


		const blockFlag = checkBlock(blackSubject, blackContent, blackFrom, email);

		if (blockFlag) {
			message.setReject('Message rejected');
			return;
		}

		let account = await accountService.selectByEmailIncludeDel({ env: env }, message.to);

		if (!account) {
			const baseEmail = emailUtils.getBaseEmail(message.to);
			if (baseEmail && baseEmail !== message.to) {
				account = await accountService.selectByEmailIncludeDel({ env: env }, baseEmail);
			}
		}

		if (!account && noRecipient === settingConst.noRecipient.CLOSE) {
			message.setReject('Recipient not found');
			return;
		}

		let userRow = {}

		if (account) {
			 userRow = await userService.selectByIdIncludeDel({ env: env }, account.userId);
		}

		if (account && userRow.email !== env.admin) {

			let { banEmail, availDomain } = await roleService.selectByUserId({ env: env }, account.userId);

			if (!roleService.hasAvailDomainPerm(availDomain, message.to)) {
				message.setReject('The recipient is not authorized to use this domain.');
				return;
			}

			if(roleService.isBanEmail(banEmail, email.from.address)) {
				message.setReject('The recipient is disabled from receiving emails.');
				return;
			}

		}


		if (!email.to) {
			email.to = [{ address: message.to, name: emailUtils.getName(message.to)}]
		}

		const toName = email.to.find(item => item.address === message.to)?.name || '';
		const code = await aiService.extractCode({ env }, email, { aiCode, aiCodeFilter });
		const fromAddress = email.from?.address || '';

		const params = {
			toEmail: message.to,
			toName: toName,
			sendEmail: fromAddress,
			name: email.from?.name || emailUtils.getName(fromAddress),
			senderEmail: message.from || '',
			subject: email.subject,
			code,
			content: email.html,
			text: email.text,
			cc: email.cc ? JSON.stringify(email.cc) : '[]',
			bcc: email.bcc ? JSON.stringify(email.bcc) : '[]',
			recipient: JSON.stringify(email.to),
			inReplyTo: email.inReplyTo,
			relation: email.references,
			messageId: email.messageId,
			userId: account ? account.userId : 0,
			accountId: account ? account.accountId : 0,
			isDel: isDel.NORMAL,
			status: account ? emailConst.status.RECEIVE : emailConst.status.NOONE
		};

		const emailRow = await emailService.receive({ env }, params, email.attachments, r2Domain);

		// 有账号才推个人收件箱；无人收件（无 account / userId=0）只推全部邮件。
		notifyMailWs(env, ctx, emailRow);

		// ================= 邮件自动回复开始 =================
try {
    // 需要开启自动回复的域名
    const autoReplyDomain = 'railgungame.cc';

    // 统一自动回复的发件邮箱
    const autoReplyEmail = 'notification@railgungame.cc';

    // 获取发件人和收件人
    const sender = (message.from || '').toLowerCase();
    const recipient = message.to.toLowerCase();

    // 获取邮件头信息
    const autoSubmitted = message.headers.get('Auto-Submitted');
    const precedence = message.headers.get('Precedence');

    // 判断是否符合自动回复条件
    if (
        recipient.endsWith('@' + autoReplyDomain) &&
        account?.userId &&
        sender &&
        sender !== '<>' &&
        sender !== recipient &&
        sender !== autoReplyEmail &&
        !sender.includes('noreply') &&
        !sender.includes('no-reply') &&
        !sender.includes('mailer-daemon') &&
        !sender.includes('postmaster') &&
        (!autoSubmitted || autoSubmitted.toLowerCase() === 'no') &&
        !['bulk', 'list', 'junk'].includes(precedence?.toLowerCase()) &&
        !message.headers.has('List-Id') &&
        !message.headers.has('In-Reply-To') &&
        !message.headers.has('References')
    ) {
        await message.reply({
            from: autoReplyEmail,
            subject: '【超电磁炮SCPSL】您的邮件已收到',

            text: `您好！

您的邮件已成功送达超电磁炮服务器管理组。

我们将尽快处理您的申请，请耐心等待，切勿重复提交。

此邮件由系统自动发送，请勿直接回复。

超电磁炮SCPSL`,

            headers: {
                'Auto-Submitted': 'auto-replied'
            }
        });

        console.log('自动回复发送成功');
    }

} catch (error) {
    console.error('自动回复发送失败', error);
}
// ================= 邮件自动回复结束 =================
		// ================= 独立邮箱转发开始 =================
try {
    // 获取当前收件邮箱
    const recipient = message.to.trim().toLowerCase();

    // 仅处理已存在的账户及指定域名
    if (account?.userId && recipient.endsWith('@railgungame.cc')) {

        // 构建 KV 查询键
        const forwardKey = 'forward:' + recipient;

        // 获取对应的转发邮箱
        const forwardTo = (await env.kv.get(forwardKey))?.trim();

        // 存在转发配置时执行
        if (forwardTo) {

            // 检查邮箱格式
            const emailRegex = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

            // 防止转发回自己的域名造成循环
            if (
                emailRegex.test(forwardTo) &&
                !forwardTo.toLowerCase().endsWith('@railgungame.cc')
            ) {

                await message.forward(forwardTo);

                console.log('独立邮箱转发成功');

            } else {
                console.warn('转发地址格式错误或存在循环转发风险');
            }
        }
    }

} catch (error) {
    console.error('独立邮箱转发失败', error);
}
// ================= 独立邮箱转发结束 =================
		

		if (ruleType === settingConst.ruleType.RULE) {
			if (!emailService.matchForwardRule({
				ruleEmail,
				userEmail: userRow?.email
			})) {
				return;
			}
		}

		//转发到TG
		if (tgBotStatus === settingConst.tgBotStatus.OPEN && tgChatId) {
			await telegramService.sendEmailToBot({ env }, emailRow)
		}

		//转发到其他邮箱
		// if (forwardStatus === settingConst.forwardStatus.OPEN && forwardEmail) {

		// 	const emails = forwardEmail.split(',');

		// 	await Promise.all(emails.map(async email => {

		// 		try {
		// 			await message.forward(email);
		// 		} catch (e) {
		// 			console.error({ operation: 'email.forward', ...errorDetails(e) });
		// 		}

		// 	}));

		// }

		//转发到 Webhook
		if (webhookStatus === settingConst.webhookStatus.OPEN && webhookUrl) {
			await webhookService.sendEmail({ env }, emailRow, webhookUrl, webhookRetry, webhookSecret);
		}

	} catch (e) {
		console.error({ operation: 'email.receive', ...errorDetails(e) });
		throw e
	}
}

function checkBlock(blackSubjectStr, blackContentStr, blackFromStr, email) {

	const blackFromList = blackFromStr ? blackFromStr.split(',') : []
	const blackContentList = blackContentStr ? blackContentStr.split(',') : []
	const blackSubjectList = blackSubjectStr ? blackSubjectStr.split(',') : []

	for (const blackSubject of blackSubjectList) {
		if (email.subject?.includes(blackSubject)) {
			return true
		}
	}

	for (const blackContent of blackContentList) {
		if (email.html?.includes(blackContent) || email.text?.includes(blackContent)) {
			return true
		}
	}

	for (const blackFrom of blackFromList) {
		if (email.from.address === blackFrom || emailUtils.getDomain(email.from.address) === blackFrom) {
			return true
		}
	}

	return false

}
