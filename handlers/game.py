import asyncio
import html
import logging
from telegram import Update
from telegram.ext import ContextTypes, CommandHandler, CallbackQueryHandler
import config
import database
import othello_game

logger = logging.getLogger(__name__)

lobby_tasks = {}
BOT_USERNAME = None


async def _lobby_timeout(chat_id, bot):
    try:
        await asyncio.sleep(120)
        lobby = othello_game.lobbies.get(chat_id)
        if lobby and len(lobby['players']) < 2:
            del othello_game.lobbies[chat_id]
            await database.delete_othello_lobby(chat_id)
            await bot.send_message(
                chat_id=chat_id,
                text="⏰ **زمان به پایان رسید!** بازیکن دیگری اضافه نشد و لابی بسته شد.\n\nبرای شروع دوباره از دستور /game یا /tello استفاده کنید."
            )
    except asyncio.CancelledError:
        pass
    except Exception as e:
        logger.error(f"Lobby timeout error: {e}")


def schedule_lobby_timeout(chat_id, bot):
    cancel_lobby_timeout(chat_id)
    lobby_tasks[chat_id] = asyncio.create_task(_lobby_timeout(chat_id, bot))


def cancel_lobby_timeout(chat_id):
    task = lobby_tasks.pop(chat_id, None)
    if task:
        task.cancel()


def game_button(text, url, use_webapp, chat_type):
    if use_webapp and chat_type not in ("group", "supergroup"):
        return {"text": text, "web_app": {"url": url}}
    return {"text": text, "url": url}


def snake_button(chat_type: str) -> dict:
    """Snake launch button.

    Scores are saved by Telegram user ID, which only exists when the game is
    opened as a Mini App. Telegram forbids web_app buttons in groups, so there
    we deep-link to the bot's private chat (/start snake) which then shows a
    real Mini App button — a plain URL would open in a browser with no identity.
    """
    url = f"{config.WEBHOOK_URL}/game"
    if chat_type in ("group", "supergroup"):
        if BOT_USERNAME:
            return {"text": "🐍 بازی مار (Snake Pro)", "url": f"https://t.me/{BOT_USERNAME}?start=snake"}
        return {"text": "🐍 بازی مار (Snake Pro)", "url": url}
    return {"text": "🐍 بازی مار (Snake Pro)", "web_app": {"url": url}}


def shooter_button(chat_type: str) -> dict:
    return game_button("🔫 میدان آتش (شوتر)", f"{config.WEBHOOK_URL}/shooter/", True, chat_type)


async def shooter_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await update.message.reply_text(
        "🔫 میدان آتش\n\nبرای ورود به لابی دکمه زیر را بزنید:",
        api_kwargs={"reply_markup": {"inline_keyboard": [[shooter_button(update.effective_chat.type)]]}},
    )


def game_menu_rows(chat_type: str) -> list:
    rows = [[snake_button(chat_type)], [{"text": "⚫⚪ میدان مسابقه اتللو", "callback_data": "oth_hub"}]]
    rows.append([shooter_button(chat_type)])
    return rows


def lobby_markup(chat_id: int | None = None):
    return {"inline_keyboard": othello_game.lobby_buttons(chat_id)}


async def start_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    text = update.message.text or ""
    parts = text.split()
    if len(parts) >= 2 and parts[1].startswith("othello_"):
        gid = parts[1][8:]
        g = othello_game.games.get(gid)
        if not g:
            await update.message.reply_text("❌ بازی پیدا نشد یا قبلاً به پایان رسیده است.")
            return
        url = f"{config.WEBHOOK_URL}/tello?game_id={gid}"
        btn = game_button("⚫ ورود به بازی اتللو", url, True, "private")
        await update.message.reply_text(
            f"⚫ **بازی اتللو**\n\n{g['black']['name']} (●) در برابر {g['white']['name']} (○)\n\nجهت شروع روی دکمه زیر بزنید:",
            parse_mode="Markdown",
            api_kwargs={"reply_markup": {"inline_keyboard": [[btn]]}}
        )
    elif len(parts) >= 2 and parts[1] == "snake":
        await update.message.reply_text(
            "🐍 **بازی مار (Snake Pro)**\n\nبرای شروع روی دکمه زیر ضربه بزنید — رکورد شما در جدول برترین‌ها ذخیره خواهد شد.",
            parse_mode="Markdown",
            api_kwargs={"reply_markup": {"inline_keyboard": [[snake_button("private")]]}}
        )
    else:
        await update.message.reply_text(
            "🎮 **منوی بازی‌ها**\n\nبرای دیدن لیست بازی‌ها از /game یا برای شروع اتللو از /tello استفاده کنید!",
            parse_mode="Markdown"
        )


async def game_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        ct = update.effective_chat.type
        await context.bot.send_message(
            chat_id=update.effective_chat.id,
            text="🎮 **منوی بازی‌ها**\n\nبازی مورد نظر خود را انتخاب کنید:",
            parse_mode="Markdown",
            api_kwargs={
                "reply_markup": {
                    "inline_keyboard": game_menu_rows(ct)
                }
            }
        )
    except Exception as e:
        logger.error(f"Game command error: {e}")
        await update.message.reply_text("❌ باز کردن منوی بازی‌ها امکان‌پذیر نبود. لطفاً بعداً دوباره امتحان کنید.")


async def tello_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        chat_id = update.effective_chat.id
        uid = str(update.effective_user.id)

        for gid, g in list(othello_game.games.items()):
            if not g['game_over'] and (g['black']['id'] == uid or g['white']['id'] == uid):
                url = f"{config.WEBHOOK_URL}/tello?game_id={gid}"
                btn = game_button("⚫ ادامه بازی اتللو", url, True, update.effective_chat.type)
                await context.bot.send_message(
                    chat_id=chat_id, text="⚫ شما یک بازی ناتمام اتللو دارید!",
                    api_kwargs={"reply_markup": {"inline_keyboard": [[btn]]}}
                )
                return

        othello_game.get_or_create_lobby(chat_id)
        schedule_lobby_timeout(chat_id, context.bot)
        text = othello_game.lobby_text(chat_id)
        await context.bot.send_message(
            chat_id=chat_id, text=text, parse_mode="Markdown",
            api_kwargs={"reply_markup": lobby_markup(chat_id)}
        )
    except Exception as e:
        logger.error(f"Tello command error: {e}")
        await update.message.reply_text("❌ ایجاد لابی امکان‌پذیر نبود. لطفاً بعداً دوباره امتحان کنید.")


async def othello_callback(update: Update, context: ContextTypes.DEFAULT_TYPE):
    query = update.callback_query
    user = update.effective_user
    uid = str(user.id)
    name = user.first_name or "Player"
    chat_id = update.effective_chat.id
    data = query.data

    # NOTE: Do NOT call query.answer() here unconditionally.
    # Each branch must answer the query exactly once, with the appropriate message.

    if data == "oth_hub":
        await query.answer()
        othello_game.get_or_create_lobby(chat_id)
        schedule_lobby_timeout(chat_id, context.bot)
        text = othello_game.lobby_text(chat_id)
        try:
            await query.edit_message_text(
                text=text, parse_mode="Markdown",
                api_kwargs={"reply_markup": lobby_markup(chat_id)}
            )
        except Exception:
            await context.bot.send_message(
                chat_id=chat_id, text=text, parse_mode="Markdown",
                api_kwargs={"reply_markup": lobby_markup(chat_id)}
            )
        return

    if data in ("oth_slot_b", "oth_slot_w", "oth_join"):
        target_slot = 'black' if data == "oth_slot_b" else ('white' if data == "oth_slot_w" else 'black')
        ok, err = othello_game.lobby_join_slot(chat_id, uid, name, target_slot)
        schedule_lobby_timeout(chat_id, context.bot)

        if not ok and err:
            # Answer with the error message as a popup alert — the ONLY answer call for this branch
            await query.answer(err, show_alert=True)
            return

        # Joined successfully — answer with a toast and update the lobby message
        slot_emoji = "⚫" if target_slot == "black" else "⚪"
        slot_fa = "سیاه (●)" if target_slot == "black" else "سفید (○)"
        await query.answer(f"{slot_emoji} شما جایگاه {slot_fa} را انتخاب کردید!", show_alert=False)
        text = othello_game.lobby_text(chat_id)
        try:
            await query.edit_message_text(
                text=text, parse_mode="Markdown",
                api_kwargs={"reply_markup": lobby_markup(chat_id)}
            )
        except Exception:
            pass

        gid = await othello_game.check_match(chat_id)
        if gid:
            await send_match_started_card(context.bot, chat_id, gid, update.effective_chat.type)

    elif data == "oth_vs_ai":
        gid = await othello_game.create_ai_game(uid, name, 'b')
        await query.answer("🤖 در حال شروع مسابقه با ربات هوش مصنوعی!", show_alert=True)
        await send_match_started_card(context.bot, chat_id, gid, update.effective_chat.type)

    elif data == "oth_quick":
        gid, opp = await othello_game.join_quick_match(uid, name, chat_id)
        if gid:
            await query.answer("⚡ حریف پیدا شد! در حال شروع بازی...", show_alert=True)
            await send_match_started_card(context.bot, chat_id, gid, update.effective_chat.type)
            if opp and opp.get('chat_id') and opp['chat_id'] != chat_id:
                await send_match_started_card(context.bot, opp['chat_id'], gid, 'private')
        else:
            await query.answer("⚡ در صف انتظار قرار گرفتید! به محض پیدا شدن حریف مطلع می‌شوید.", show_alert=True)

    elif data == "oth_leave":
        ok, err = othello_game.lobby_remove(chat_id, uid)
        if not ok:
            await query.answer(err or "شما در این لابی حضور ندارید.", show_alert=True)
            return
        await query.answer("🚪 از لابی خارج شدید.")
        text = othello_game.lobby_text(chat_id)
        try:
            await query.edit_message_text(
                text=text, parse_mode="Markdown",
                api_kwargs={"reply_markup": lobby_markup(chat_id)}
            )
        except Exception:
            pass

    elif data == "oth_close":
        await query.answer("🚪 لابی بسته شد.")
        if chat_id in othello_game.lobbies:
            del othello_game.lobbies[chat_id]
        cancel_lobby_timeout(chat_id)
        await database.delete_othello_lobby(chat_id)
        try:
            await query.edit_message_text("🚪 **لابی بسته شد.** برای باز کردن میدان مسابقه جدید از /tello استفاده کنید.", parse_mode="Markdown")
        except Exception:
            pass

    else:
        # Fallback: always answer any unhandled oth_ callback to avoid Telegram timeout
        await query.answer()


async def send_match_started_card(bot, chat_id: int, gid: str, chat_type: str = "private"):
    """Send the match-started card.

    Telegram ONLY allows web_app buttons in private chats.
    In groups/supergroups we must use a url deep-link instead.
    """
    g = othello_game.games.get(gid)
    if not g:
        return
    uname = BOT_USERNAME or getattr(bot, 'username', '') or 'bot'
    deep_link = f"https://t.me/{uname}?start=othello_{gid}"
    web_url = f"{config.WEBHOOK_URL}/tello?game_id={gid}"

    # Choose button type based on chat type:
    # - private chat → web_app (opens Mini App directly)
    # - group/supergroup → url deep-link (opens bot PM first, then Mini App)
    is_private = chat_type == "private"
    if is_private:
        play_btn = {"text": "⚫ ورود به بازی (مینی‌اپ)", "web_app": {"url": web_url}}
    else:
        # In groups web_app is not allowed — send deep link that opens the Mini App in PM
        play_btn = {"text": "⚫ ورود به بازی", "url": deep_link}

    buttons = [[play_btn]]
    # In private, also offer a plain URL fallback for browsers without Mini App support
    if is_private:
        buttons[0].append({"text": "🔗 باز کردن در مرورگر", "url": web_url})

    await bot.send_message(
        chat_id=chat_id,
        text=(
            f"🎉 **مسابقه اتللو آغاز شد!**\n\n"
            f"⚫ **سیاه**: {g['black']['name']}\n"
            f"⚪ **سفید**: {g['white']['name']}\n\n"
            + ("برای اجرای بازی روی دکمه زیر ضربه بزنید!" if is_private
               else "روی **ورود به بازی** ضربه بزنید — بازی در گفتگوی خصوصی شما با ربات اجرا خواهد شد.")
        ),
        parse_mode="Markdown",
        api_kwargs={"reply_markup": {"inline_keyboard": buttons}}
    )


async def leaderboard_command(update: Update, context: ContextTypes.DEFAULT_TYPE):
    try:
        rows = await database.get_leaderboard()
        if not rows:
            await update.message.reply_text("🏆 هنوز امتیازی ثبت نشده است. اولین نفری باشید که بازی می‌کند!")
            return
        me_id = str(update.effective_user.id) if update.effective_user else None
        medals = {1: "🥇", 2: "🥈", 3: "🥉"}

        def line(rank, name, score, is_me):
            label = medals.get(rank, f"<b>{rank}.</b>")
            mark = "  ◀ شما" if is_me else ""
            return f"{label} <b>{html.escape((name or 'بازیکن')[:20])}</b> — <code>{score}</code> امتیاز{mark}\n"

        text = "🏆 <b>جدول برترین‌های بازی مار (Snake Pro)</b>\n\n"
        in_top = False
        for r in rows:
            is_me = r['user_id'] == me_id
            in_top = in_top or is_me
            text += line(r['rank'], r['user_name'], r['score'], is_me)

        # Player outside the top 10 still sees where they stand.
        if me_id and not in_top:
            me = await database.get_user_rank(int(me_id))
            if me:
                text += "…\n" + line(me['rank'], me['user_name'], me['score'], True)
        await update.message.reply_text(text, parse_mode="HTML")
    except Exception as e:
        logger.error(f"Leaderboard error: {e}")
        await update.message.reply_text("❌ دریافت جدول برترین‌ها امکان‌پذیر نبود.")


game_handler = CommandHandler("game", game_command)
shooter_handler = CommandHandler("shooter", shooter_command)
tello_handler = CommandHandler("tello", tello_command)
othello_callback_handler = CallbackQueryHandler(othello_callback, pattern="^oth_")
leaderboard_handler = CommandHandler("leaderboard", leaderboard_command)
start_handler = CommandHandler("start", start_command)
