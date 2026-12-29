import { Cabbage, CabbageWidget } from "../cabbage.js";
// MIT License
// Copyright (c) 2024 Rory Walsh
// See the LICENSE file for details.

import { CabbageUtils } from "../utils.js";

function escapeTextAreaHtml(text) {
    return String(text ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
}

/**
 * TextEditor class
 */
export class TextEditor extends CabbageWidget {
    static initialProps = {
            "bounds": {
                "top": 0,
                "left": 0,
                "width": 200,
                "height": 300
            },
            "channels": [
                {
                    "id": "textEditor",
                    "event": "valueChanged",
                    "type": "string"
                }
            ],

            "automatable": false,


            "style": {
                "opacity": 1,
                "borderRadius": 4,
                "backgroundColor": "#0295cf",
                "fontFamily": "Verdana",
                "fontSize": 14,
                "fontColor": "#222222",
                "textAlign": "left"
            },
            "label": {
                "text": ""
            }
        };
    constructor() {
        super();
        this.vscode = null;
        this.widgetDiv = null;
        this.inputHandler = null;
    }

    getText() {
        const channel = this.props.channels?.[0];
        if (channel && typeof channel.stringValue === "string") {
            return channel.stringValue;
        }
        const labelText = this.props.label?.text;
        return typeof labelText === "string" ? labelText : "";
    }

    updateValueFromEditor(value) {
        const channel = this.props.channels?.[0];
        if (channel) {
            if ((channel.type || "number") === "string") {
                channel.stringValue = value;
            } else if (channel.range) {
                channel.range.value = value;
            }
        }
        Cabbage.sendControlData({
            channel: CabbageUtils.getChannelId(this.props),
            value,
            gesture: "complete"
        }, this.vscode);
    }

    mount(widgetDiv, mode) {
        if (mode !== 'performance') {
            return;
        }
        this.widgetDiv = widgetDiv;
        if (!this.inputHandler) {
            this.inputHandler = (event) => {
                const target = event.target;
                if (!target || target.tagName !== "TEXTAREA" || !widgetDiv.contains(target)) {
                    return;
                }
                this.updateValueFromEditor(target.value);
            };
            widgetDiv.addEventListener("input", this.inputHandler);
        }
        widgetDiv.TextEditorInstance = this;
    }

    unmount() {
        if (this.inputHandler && this.widgetDiv) {
            this.widgetDiv.removeEventListener("input", this.inputHandler);
        }
        this.inputHandler = null;
        this.widgetDiv = null;
    }

    toHTML() {
        const fontSize = this.props.style.fontSize === "auto" ? Math.max(this.props.bounds.height * 0.8, 12) : this.props.style.fontSize;
        const alignMap = {
            'left': 'start',
            'center': 'center',
            'centre': 'center',
            'right': 'end',
        };
        const textAlign = alignMap[this.props.style.textAlign] || 'start';

        return `
    <textarea style="width: 100%; height: 100%; background-color: ${this.props.style.backgroundColor}; 
    color: ${this.props.style.fontColor}; font-family: ${this.props.style.fontFamily}; font-size: ${fontSize}px; 
    text-align: ${textAlign}; padding: 10px; box-sizing: border-box; border: none; resize: none; position:absolute; opacity: ${this.props.style.opacity}; display: ${this.props.visible ? 'block' : 'none'};">
${escapeTextAreaHtml(this.getText())}
        </textarea>
    `;
    }
    render() {
        this.widgetDiv.innerHTML = this.toHTML();
    }
}
