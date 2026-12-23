## Symetrix DSP

This module will allow you to control your Symetrix DSP using TCP commands and ready incomming data.

### Configuration

- In Companion, specify the IP address of the Symetrix DSP and the DSP TCP control port (defaults to 48631)

**UDP Feedback**
- **Enable UDP feedback** — on by default. Button feedback is delivered over the DSP's native UDP subscribe/push protocol instead of waiting on TCP push, which is noticeably faster (~100ms or better). Button presses always go out over the TCP connection regardless of this setting.
- **DSP UDP Port** — default `49184`
- **Local Source Port** — default `49152`; change only if your hardware doesn't require a fixed source port (some Symetrix units, e.g. the Radius 12x8 EX, do not reply at all on an ephemeral port)
- **Requested Update Period** — 50 / 100 / 1000 ms
- **Resubscribe / Keepalive Interval (ms)** — default `1000`; subscriptions expire on the DSP if not refreshed periodically
- **Allow fallback to any local port if source port binding fails** — off by default, so a bind conflict on hardware that needs the fixed port is reported clearly instead of silently degrading

### Available actions

**General**
- flash_dsp
- reboot_dsp

**Setup**
- load_preset
- load_global_preset
- get_latest_preset _(Will get the latest recalled preset from DSP to send to feedback in case a preset is recalled from SymView)_

**Change control values**
- set_value _(Set control number to a specific number 0 - 65535)_
- change_value _(Set control number to a specific number 0 - 65535)_
- toggle_on_off _(If value of control number is greater than 0, value is set to 0. If value is 0, value will be set to 65535)_

### Available feedbacks

**General**
- connected _(Is true when a TCP connection is active with the DSP)_

**Values**
- on_off_value _(Is **true** when a control number has a positive value other than **0**)_

### Available variables

**General**
- connected _(Is **true** when a TCP connection is active with the DSP)_

**Setup**
- last_preset _(Last recalled preset from the TCP connection. Recalls from Symview will not be displayed)_

**Control values**
- control_value_### _(Returns the current value of a control number when it updates. **Push must be enabled in Composer for the specific control number** to receive its value from the moment Companion connects. With UDP feedback enabled (default), a control number without Push is also subscribed for live updates the first time a button action using it is pressed)_


_Note:_ As you can see, the values of control numbers dynamically stored in a variable (replace ### with the control number). 
If a variable does not exist yet, it will be created on the go when needed.
