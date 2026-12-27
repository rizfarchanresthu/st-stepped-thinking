import { event_types, eventSource, extension_prompt_roles, substituteParams } from '../../../../../script.js';
import { formatInstructModeChat } from '../../../../instruct-mode.js';
import { settings } from '../settings/settings.js';
import { getContext } from '../../../../extensions.js';
import { oai_settings } from '../../../../openai.js';
import { power_user } from '../../../../power-user.js';

const DUMMY_SYMBOL = '۞'; // rare symbol, costs 2 tokens for popular models: https://www.prompttokencounter.com/
const DUMMY_SYMBOL_TOKEN_SIZE = 2;

/**
 * @type {[{actual: string, desired: string}]}
 */
let textCompletionAdjustments = [];
/**
 * @type {[{actual: string, desired: string, name: string}]}
 */
let chatCompletionAdjustments = [];
/**
 * @type {boolean}
 */
let thoughtGenerationActive = false;
/**
 * @type {string}
 */
let activeThoughtPrompt = '';

export function registerPromptAdjustmentListeners() {
    eventSource.makeFirst(event_types.GENERATE_BEFORE_COMBINE_PROMPTS, event => {
        for (const completion of textCompletionAdjustments) {
            const mes = event.finalMesSend.find(mes => mes.message.trim() === completion.actual.trim());
            if (!mes) {
                console.warn(`[Stepped Thinking] Cannot find the expected prompt injection: ${completion.actual}`);
                continue;
            }

            mes.message = completion.desired;
        }

        textCompletionAdjustments = [];
    });

    eventSource.makeFirst(event_types.CHAT_COMPLETION_PROMPT_READY, event => {
        for (const completion of chatCompletionAdjustments) {
            const mes = event.chat.find(mes => mes.content.trim() === completion.actual.trim());
            if (!mes) {
                console.warn(`[Stepped Thinking] Cannot find the expected prompt injection: ${completion.actual}`);
                continue;
            }

            mes.content = completion.desired;
            mes.name = completion.name;
        }

        chatCompletionAdjustments = [];
    });

    eventSource.on(event_types.CHAT_COMPLETION_PROMPT_READY, stripReplyInstructionsFromChatCompletion);
    eventSource.on(event_types.GENERATE_AFTER_COMBINE_PROMPTS, stripReplyInstructionsFromTextCompletion);
    eventSource.on(event_types.GENERATION_STOPPED, () => resetPromptAdjustments);
}

/**
 * @param {boolean} active
 * @return {void}
 */
export function setThoughtGenerationActive(active) {
    thoughtGenerationActive = Boolean(active);
    if (!thoughtGenerationActive) {
        activeThoughtPrompt = '';
    }
}

/**
 * @return {boolean}
 */
export function isThoughtGenerationActive() {
    return thoughtGenerationActive;
}

/**
 * @param {string} thoughtPrompt
 * @return {void}
 */
export function setActiveThoughtPrompt(thoughtPrompt) {
    activeThoughtPrompt = thoughtPrompt ?? '';
}

/**
 * @param {string} prompt
 * @return {string}
 */
export function wrapThinkingPrompt(prompt) {
    return [
        'Pause the roleplay. This is a private notes step, not the character reply.',
        'Output only the notes requested below.',
        'Do not write dialogue, narration, actions, or {{char}}\'s next reply.',
        'The latest user message is scene context only, including a Generate instruction. Do not answer it as {{char}}.',
        'Earlier thought blocks are not a writing template when they contain dialogue or narration.',
        '',
        prompt,
        '',
        'Stop after the notes. Do not continue the scene.',
    ].join('\n');
}

/**
 * @return {void}
 */
export function resetPromptAdjustments() {
    textCompletionAdjustments = [];
    chatCompletionAdjustments = [];
}

/**
 * @param {{chat: object[], dryRun?: boolean}} event
 * @return {void}
 */
function stripReplyInstructionsFromChatCompletion(event) {
    if (!thoughtGenerationActive || !Array.isArray(event?.chat)) {
        return;
    }

    for (const instruction of getActiveReplyInstructionTexts()) {
        stripJailbreakFromChat(event.chat, instruction);
    }

    keepThoughtPromptLast(event.chat);
}

/**
 * @param {{prompt: string, dryRun?: boolean}} event
 * @return {void}
 */
function stripReplyInstructionsFromTextCompletion(event) {
    if (!thoughtGenerationActive || typeof event?.prompt !== 'string') {
        return;
    }

    for (const instruction of getActiveReplyInstructionTexts()) {
        const needle = normalizePromptText(instruction);
        if (!needle) {
            continue;
        }

        const normalizedPrompt = normalizePromptText(event.prompt);
        if (normalizedPrompt.includes(needle)) {
            event.prompt = normalizedPrompt.replaceAll(needle, '');
        }
    }
}

/**
 * @param {object[]} chat
 * @param {string} jailbreak
 * @return {void}
 */
function stripJailbreakFromChat(chat, jailbreak) {
    const needle = normalizePromptText(jailbreak);
    if (!needle) {
        return;
    }

    for (let i = chat.length - 1; i >= 0; i--) {
        const content = chat[i]?.content;
        if (typeof content !== 'string') {
            continue;
        }

        const normalized = normalizePromptText(content);
        if (normalized === needle) {
            chat.splice(i, 1);
            continue;
        }

        if (normalized.includes(needle)) {
            chat[i].content = normalized.replaceAll(needle, '').trim();
            if (!chat[i].content) {
                chat.splice(i, 1);
            }
        }
    }
}

/**
 * @param {string} value
 * @return {string}
 */
function normalizePromptText(value) {
    return String(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
}

/**
 * @param {object[]} chat
 * @return {void}
 */
function keepThoughtPromptLast(chat) {
    const thoughtPrompt = substituteParams(activeThoughtPrompt).trim();
    if (!thoughtPrompt) {
        return;
    }

    const thoughtIndex = chat.findIndex(message =>
        typeof message?.content === 'string' && message.content.includes(thoughtPrompt)
    );
    if (thoughtIndex === -1 || thoughtIndex === chat.length - 1) {
        return;
    }

    const [thoughtMessage] = chat.splice(thoughtIndex, 1);
    chat.push(thoughtMessage);
}

/**
 * @return {string[]}
 */
function getActiveReplyInstructionTexts() {
    return uniquePromptTexts([
        ...getActiveMainPromptTexts(),
        ...getActiveJailbreakTexts(),
    ]);
}

/**
 * @return {string[]}
 */
function getActiveMainPromptTexts() {
    const context = getContext();
    const characterId = Number(context.characterId);
    const character = Number.isInteger(characterId) ? context.characters?.[characterId] : null;
    const characterMain = (
        context.chatMetadata?.system_prompt
        || character?.data?.system_prompt
        || ''
    ).trim();
    const texts = [];

    if (context.mainApi !== 'openai') {
        if (!power_user.sysprompt?.enabled) {
            return texts;
        }

        const original = power_user.sysprompt.content ?? '';
        if (power_user.prefer_character_prompt && characterMain) {
            texts.push(substituteParams(characterMain, { original }));
        }

        texts.push(substituteParams(original));
        return uniquePromptTexts(texts);
    }

    const mainPrompt = oai_settings.prompts?.find(prompt => prompt.identifier === 'main');
    const original = mainPrompt?.content ? substituteParams(mainPrompt.content) : '';
    const canOverride = Boolean(
        power_user.prefer_character_prompt
        && characterMain
        && mainPrompt
        && mainPrompt.forbid_overrides !== true,
    );

    if (canOverride) {
        texts.push(substituteParams(characterMain, { original }));
    }

    texts.push(original);
    return uniquePromptTexts(texts);
}

/**
 * @return {string[]}
 */
function getActiveJailbreakTexts() {
    const context = getContext();
    const characterId = Number(context.characterId);
    const character = Number.isInteger(characterId) ? context.characters?.[characterId] : null;
    const characterJailbreak = character?.data?.post_history_instructions?.trim() ?? '';
    const texts = [];

    if (context.mainApi !== 'openai') {
        if (!power_user.sysprompt?.enabled) {
            return texts;
        }

        const original = power_user.sysprompt.post_history ?? '';
        if (power_user.prefer_character_jailbreak && characterJailbreak) {
            texts.push(substituteParams(characterJailbreak, { original }));
        }

        texts.push(substituteParams(original));
        return uniquePromptTexts(texts);
    }

    const jailbreakPrompt = oai_settings.prompts?.find(prompt => prompt.identifier === 'jailbreak');
    const original = jailbreakPrompt?.content ? substituteParams(jailbreakPrompt.content) : '';
    const canOverride = Boolean(
        power_user.prefer_character_jailbreak
        && characterJailbreak
        && jailbreakPrompt
        && jailbreakPrompt.forbid_overrides !== true,
    );

    if (canOverride) {
        texts.push(substituteParams(characterJailbreak, { original }));
    }

    texts.push(original);
    return uniquePromptTexts(texts);
}

/**
 * @param {string[]} texts
 * @return {string[]}
 */
function uniquePromptTexts(texts) {
    return [...new Set(texts.map(normalizePromptText).filter(Boolean))];
}

/**
 * @param {string} thoughtPrompt
 * @param {string} ownerCharacterName
 * @return {Promise<string>}
 */
export async function adjustPromptForCharacter(thoughtPrompt, ownerCharacterName) {
    const context = getContext();
    if (context.mainApi === 'openai') {
        return await addChatCompletionAdjustment(thoughtPrompt, ownerCharacterName);
    } else {
        return await addTextCompletionAdjustment(thoughtPrompt, ownerCharacterName);
    }
}

/**
 * @param {string} thoughtPrompt
 * @param {string} ownerCharacterName
 * @return {Promise<string>}
 */
async function addTextCompletionAdjustment(thoughtPrompt, ownerCharacterName) {
    const context = getContext();
    if (ownerCharacterName === context.name2) {
        return thoughtPrompt;
    }

    const actualPrompt = formatTextCompletionThought(context.name2, thoughtPrompt);
    const desiredPrompt = formatTextCompletionThought(ownerCharacterName, thoughtPrompt);

    if (actualPrompt === desiredPrompt) {
        return thoughtPrompt;
    }

    // Preventing context overflow. It is easier to increase the length than recalculate the prompt size afterward
    let thoughtExpandedPrompt = thoughtPrompt;
    let actualExpandedPrompt = actualPrompt;

    const actualPromptTokenCount = await context.getTokenCountAsync(actualPrompt);
    const desiredPromptTokenCount = await context.getTokenCountAsync(desiredPrompt);
    if (actualPromptTokenCount < desiredPromptTokenCount) {
        thoughtExpandedPrompt += getExpansionToMatchDesiredTokenCount(actualPromptTokenCount, desiredPromptTokenCount);
        actualExpandedPrompt = formatTextCompletionThought(context.name2, thoughtExpandedPrompt);
    }

    textCompletionAdjustments.push({ actual: actualExpandedPrompt, desired: desiredPrompt });

    return thoughtExpandedPrompt;
}

async function addChatCompletionAdjustment(thoughtPrompt, ownerCharacterName) {
    const context = getContext();

    // COMPLETION
    if (oai_settings.names_behavior !== 1) {
        return thoughtPrompt;
    }

    const actualShortPrompt = JSON.stringify({ content: thoughtPrompt });
    const desiredShortPrompt = JSON.stringify({ content: thoughtPrompt, name: ownerCharacterName });

    // Preventing context overflow. It is easier to increase the length than recalculate the prompt size afterward
    const actualPromptTokenCount = await context.getTokenCountAsync(actualShortPrompt);
    const desiredPromptTokenCount = await context.getTokenCountAsync(desiredShortPrompt);
    const thoughtExpandedPrompt = thoughtPrompt + getExpansionToMatchDesiredTokenCount(actualPromptTokenCount, desiredPromptTokenCount);

    chatCompletionAdjustments.push({ actual: thoughtExpandedPrompt, desired: thoughtPrompt, name: ownerCharacterName });

    return thoughtExpandedPrompt;
}

/**
 * @param {number} actualPromptTokenCount
 * @param {number} desiredPromptTokenCount
 * @return {string}
 */
function getExpansionToMatchDesiredTokenCount(actualPromptTokenCount, desiredPromptTokenCount) {
    const difference = desiredPromptTokenCount - actualPromptTokenCount;
    return DUMMY_SYMBOL.repeat(Math.ceil(difference / DUMMY_SYMBOL_TOKEN_SIZE));
}

/**
 * @param {string} characterName
 * @param {string} thoughtPrompt
 * @return {string}
 */
function formatTextCompletionThought(characterName, thoughtPrompt) {
    if (!power_user.instruct.enabled) {
        if (settings.sending_thoughts_role === extension_prompt_roles.SYSTEM) {
            return thoughtPrompt;
        }

        return `${characterName}: ${thoughtPrompt}\n`;
    }

    return formatInstructModeChat(
        characterName,
        thoughtPrompt,
        settings.sending_thoughts_role === extension_prompt_roles.USER,
        settings.sending_thoughts_role === extension_prompt_roles.SYSTEM,
        '',
        getContext().name1,
        characterName,
        false,
    );
}
