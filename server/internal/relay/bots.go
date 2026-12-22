package relay

// Host-side bots (ADR-0032 §3): one connected human runs every bot slot.

import (
	"slices"

	"github.com/orteez/faultline/server/internal/protocol"
)

// BotHostEvent: Player now runs the bot in Slot and may submit for it.
type BotHostEvent struct {
	Player PlayerID
	Slot   uint8
	Bot    string
}

// BotHostEndEvent: Player, still connected, no longer runs the bot in Slot.
type BotHostEndEvent struct {
	Player PlayerID
	Slot   uint8
}

func (BotHostEvent) isEvent()    {}
func (BotHostEndEvent) isEvent() {}

const noHost = -1

func canHost(s *slot) bool { return s.claimed && s.connected && !s.ai }

// hostBotsLocked keeps the bot host while it can play, and otherwise picks the
// lowest human slot that can. The choice is sticky: a lower slot that returns
// does not take the bots back.
func (r *Room) hostBotsLocked() []Event {
	if !slices.ContainsFunc(r.slots, func(s *slot) bool { return s.bot }) {
		return nil
	}
	if r.botHost != noHost && canHost(r.slots[r.botHost]) {
		return nil
	}
	old := r.botHost
	r.botHost = slices.IndexFunc(r.slots, canHost)
	var evs []Event
	for i, d := range r.desc.Slots {
		if d.Controller != protocol.ControllerBot {
			continue
		}
		if old != noHost && r.slots[old].connected {
			evs = append(evs, BotHostEndEvent{Player: PlayerID(old), Slot: uint8(i)})
		}
		if r.botHost != noHost {
			evs = append(evs, BotHostEvent{Player: PlayerID(r.botHost), Slot: uint8(i), Bot: d.Bot})
		}
	}
	return evs
}

// actorLocked returns the slot a batch from sender acts for: the sender, or the
// bot slot every command names, which only the bot host may do.
func (r *Room) actorLocked(sender PlayerID, cmds []protocol.Command) (PlayerID, error) {
	actor := sender
	for i, c := range cmds {
		a := sender
		if int(c.Player) < len(r.slots) && r.slots[c.Player].bot {
			a = PlayerID(c.Player)
		}
		if i > 0 && a != actor {
			return 0, ErrMixedActors
		}
		actor = a
	}
	if actor != sender && r.botHost != int(sender) {
		return 0, ErrNotBotHost
	}
	return actor, nil
}
